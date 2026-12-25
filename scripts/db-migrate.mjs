// Applies db/migrations/*.sql to the database in DATABASE_URL, in name order.
// Each file runs in its own transaction together with its row in
// schema_migrations, so a failed migration leaves nothing half-applied.
//
//   npm run db:migrate              list pending migrations, change nothing
//   npm run db:migrate -- --apply   apply them
//
// The npm script loads .env.local (node --env-file-if-exists). Uses
// DATABASE_URL_UNPOOLED (the direct connection, set by the Neon integration)
// when present, else DATABASE_URL.
//
// Undo 0001 on a test branch: drop the tables in reverse foreign-key order, or
// simply delete the Neon branch and create a new one.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

const apply = process.argv.includes("--apply");
const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (add it to .env.local).");
  process.exit(1);
}

const dir = path.join(process.cwd(), "db", "migrations");
const files = (await readdir(dir)).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();

const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 60, onnotice: () => {} });
let step = "connecting";
try {
  const host = new URL(url).host;
  console.log(`Database: ${host}`);

  // The dry run only reads: a missing schema_migrations table = nothing applied yet.
  // A sleeping Neon database or a slow network can time out the first connection: try 3 times.
  let exists;
  for (let attempt = 1; ; attempt++) {
    try {
      [{ exists }] = await sql`select to_regclass('schema_migrations') is not null as exists`;
      break;
    } catch (err) {
      if (attempt === 3 || !/CONNECT_TIMEOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN/.test(`${err.code} ${err.message}`)) throw err;
      console.log(`Could not connect (try ${attempt} of 3). Trying again...`);
    }
  }
  console.log("Connected.");
  step = "preparing schema_migrations";
  if (!exists && apply) {
    await sql.begin(async (tx) => {
      await tx`create table schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )`;
      await tx`comment on table schema_migrations is 'Migration files from db/migrations already applied, by file name.'`;
      await tx`comment on column schema_migrations.name is 'File name, e.g. 0001_init.sql.'`;
      await tx`comment on column schema_migrations.applied_at is 'When it was applied.'`;
    });
  }

  const done = new Set(exists || apply ? (await sql`select name from schema_migrations`).map((r) => r.name) : []);
  const pending = files.filter((f) => !done.has(f));

  if (!pending.length) {
    console.log("Up to date. Nothing to apply.");
  } else if (!apply) {
    console.log(`Pending (${pending.length}):\n${pending.map((f) => `  ${f}`).join("\n")}`);
    console.log("Dry run: nothing changed. Run again with --apply to apply them.");
  } else {
    for (const f of pending) {
      step = `applying ${f}`;
      const text = await readFile(path.join(dir, f), "utf8");
      process.stdout.write(`Applying ${f} … `);
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx`insert into schema_migrations (name) values (${f})`;
      });
      console.log("done");
    }
  }
} catch (err) {
  console.error(`\nFailed while ${step}: ${err.message}`);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
