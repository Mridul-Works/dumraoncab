import postgres from "postgres";
import { PAUSED_MESSAGE, savesPaused } from "../db";

// Postgres connection, used when STORAGE=postgres (see lib/db.ts). Schema:
// db/migrations/*.sql, whose column comments name the TypeScript field each
// column holds. The lib/pg/* modules map rows to the types in lib/*Types.ts so
// pages and actions don't know which backend is live.
//
// DATABASE_URL should be the pooled connection string (Neon "-pooler" host or
// any PgBouncer in transaction mode), hence prepare: false.

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
export type Db = Sql | Tx;

// One pool per server process, shared across module copies (Next bundles pages,
// actions and route handlers separately) and dev hot reloads.
const g = globalThis as { __dcSql?: Sql };

export function sql(): Sql {
  if (g.__dcSql) return g.__dcSql;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("STORAGE=postgres is set but DATABASE_URL is missing.");
  g.__dcSql = postgres(url, {
    max: Number(process.env.PG_POOL_MAX) || 5,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
    // An absent optional field is written as NULL.
    transform: { undefined: null },
    // `date` columns come back as "YYYY-MM-DD" strings, as the app stores them,
    // instead of JS Dates at UTC midnight.
    types: { date: { to: 1082, from: [1082], serialize: (v: string) => v, parse: (v: string) => v } },
    onnotice: () => {},
  });
  return g.__dcSql;
}

// For single-statement writes that don't go through tx(): same SAVES_PAUSED rule.
export function assertWritable(): void {
  if (savesPaused) throw new Error(PAUSED_MESSAGE);
}

// Runs `fn` in one transaction: everything commits together or nothing does.
// Bounded so a stuck request can't hold row locks or a pooled connection for
// long: waiting for a lock gives up after 5 s, one statement after 15 s, and a
// transaction left idle is closed after 30 s. (Set per transaction because
// Neon's pooler ignores connection startup parameters.)
export function tx<R>(fn: (t: Tx) => Promise<R>): Promise<R> {
  if (savesPaused) return Promise.reject(new Error(PAUSED_MESSAGE));
  return sql().begin(async (t) => {
    await t`select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '15s', true), set_config('idle_in_transaction_session_timeout', '30s', true)`;
    return fn(t);
  }) as Promise<R>;
}

/* ------------------------------ row mapping ------------------------------ */

// NULL column → absent optional field.
export const opt = <T>(v: T | null | undefined): T | undefined => (v == null ? undefined : v);

// timestamptz column → ISO string (or absent).
export const iso = (v: Date | string | null | undefined): string | undefined => (v == null ? undefined : new Date(v).toISOString());

// `time` column ("04:30:00") → "HH:MM" (or absent).
export const hhmm = (v: string | null | undefined): string | undefined => (v ? v.slice(0, 5) : undefined);

// "" or absent → NULL, for date/time/timestamp columns the app keeps as strings.
export const orNull = (v: string | null | undefined): string | null => (v ? v : null);

// Value for a jsonb column (NULL when absent).
export const json = (v: unknown) => (v == null ? null : sql().json(v as postgres.JSONValue));

// Postgres error code for a unique-index violation.
export const isUniqueViolation = (err: unknown, index?: string) =>
  !!err &&
  typeof err === "object" &&
  (err as { code?: string }).code === "23505" &&
  (!index || (err as { constraint_name?: string }).constraint_name === index);
