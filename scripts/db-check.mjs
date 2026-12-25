// Read-only health check for the Postgres database and the file storage.
// Changes nothing: every query runs inside one READ ONLY transaction.
//
//   npm run db:check
//
// Prints: whether the connection works, which migrations are applied, how many
// rows each table holds next to the count in the data/ folder, and whether the
// file storage for uploads answers.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (add it to .env.local).");
  process.exit(1);
}

const TABLES = [
  "vendors", "vehicles", "vendor_docs", "bookings", "journal_entries", "trips",
  "vehicle_service_items", "fare_versions", "company_profile", "driver_prefs",
  "driver_drafts", "driver_otp", "driver_phones", "app_secrets", "rate_limits",
];
// Tables whose row count should equal the number of records in a data/ file.
const SOURCES = { vendors: "vendors.json", bookings: "bookings.json", journal_entries: "journal.json" };

async function localCount(file) {
  try {
    const parsed = JSON.parse(await readFile(path.join(process.cwd(), "data", file), "utf8"));
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

let failed = false;
const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 60, onnotice: () => {} });
try {
  console.log(`Database: ${new URL(url).host}`);
  const started = Date.now();
  const report = await sql.begin("READ ONLY", async (tx) => {
    const [{ version }] = await tx`select version() as version`;
    const present = (await tx`select table_name from information_schema.tables where table_schema = 'public'`).map((r) => r.table_name);
    const applied = present.includes("schema_migrations")
      ? (await tx`select name from schema_migrations order by name`).map((r) => r.name)
      : [];
    const counts = {};
    for (const t of TABLES) {
      counts[t] = present.includes(t) ? (await tx.unsafe(`select count(*)::int as n from ${t}`))[0].n : null;
    }
    return { version: version.split(" on ")[0], applied, counts };
  });
  console.log(`Connected in ${Date.now() - started} ms (${report.version}).`);

  const files = (await readdir(path.join(process.cwd(), "db", "migrations"))).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();
  const pending = files.filter((f) => !report.applied.includes(f));
  console.log(`\nMigrations: ${report.applied.length} applied, ${pending.length} pending${pending.length ? ` (${pending.join(", ")})` : ""}`);
  if (pending.length) failed = true;

  console.log("\nTable                    Rows   data/ folder");
  for (const t of TABLES) {
    const n = report.counts[t];
    const local = SOURCES[t] ? await localCount(SOURCES[t]) : null;
    let note = "";
    if (n === null) {
      note = "TABLE MISSING";
      failed = true;
    } else if (local !== null) {
      note = `${local}${local === n ? "  (same)" : "  (different)"}`;
    }
    console.log(`  ${t.padEnd(22)} ${String(n ?? "-").padStart(5)}   ${note}`);
  }
} catch (err) {
  failed = true;
  console.error(`\nDatabase check failed: ${err.message}`);
} finally {
  await sql.end({ timeout: 5 });
}

// File storage: only asks whether the bucket answers. Uploads nothing.
const { AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = process.env;
console.log("");
if (AWS_ENDPOINT_URL_S3 && AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY) {
  const bucket = process.env.FILES_BUCKET || "dumraoncab-files";
  try {
    const { S3Client, HeadBucketCommand } = await import("@aws-sdk/client-s3");
    const s3 = new S3Client({ forcePathStyle: true });
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`File storage: connected (bucket "${bucket}" exists).`);
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === "NotFound" || err?.name === "NoSuchBucket") {
      console.log(`File storage: connected (bucket "${bucket}" is not created yet: the first upload or the import creates it).`);
    } else {
      failed = true;
      console.log(`File storage: FAILED (${err?.name || "error"}${status ? ` ${status}` : ""}). Check the four AWS_* values.`);
    }
  }
} else if (process.env.BLOB_READ_WRITE_TOKEN) {
  console.log("File storage: Vercel Blob token is set (not tested here).");
} else {
  failed = true;
  console.log("File storage: NOT SET. Add AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3 and AWS_REGION to .env.local.");
}

console.log(`\nSite storage switch: STORAGE=${process.env.STORAGE || "(not set, the site still uses the old storage)"}`);
console.log(failed ? "\nResult: something needs attention (see above)." : "\nResult: all good.");
process.exitCode = failed ? 1 : 0;
