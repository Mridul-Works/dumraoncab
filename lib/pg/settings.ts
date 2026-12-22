import { assertWritable, json, sql, tx } from "./client";

// Postgres side of lib/fares.ts, lib/company.ts and the signing keys in
// lib/driverAuth.ts and lib/adminAuth.ts. The rows hold the same JSON documents
// the file stores did; the lib modules keep the types and the seed fallbacks.

/* ---------------------------------- fares ---------------------------------- */

// The live fares document: the newest published version, or null when none.
export async function latestFares<T>(): Promise<T | null> {
  const [row] = await sql()`select data from fare_versions order by id desc limit 1`;
  return row ? (row.data as T) : null;
}

// Publishing adds a version; older ones are kept as they were.
export async function publishFares(data: unknown): Promise<void> {
  assertWritable();
  await sql()`insert into fare_versions (data) values (${json(data)})`;
}

/* -------------------------------- company -------------------------------- */

export async function companyRow<T>(): Promise<T | null> {
  const [row] = await sql()`select data from company_profile where id = true`;
  return row ? (row.data as T) : null;
}

export async function saveCompanyRow(data: unknown): Promise<void> {
  assertWritable();
  await sql()`
    insert into company_profile (id, data, updated_at)
    values (true, ${json(data)}, now())
    on conflict (id) do update set data = excluded.data, updated_at = excluded.updated_at`;
}

/* ------------------------------ signing keys ------------------------------ */

// The stored key under `name` (admin-secret or driver-secret), creating it from
// `candidate` on first use. Two first requests can't end up with different
// keys: the insert does nothing if a key exists, and the select returns the
// one that is stored.
export async function storedSecret(name: string, candidate: string): Promise<string> {
  // Read first: once a key exists this is a plain read, so sign-in keeps
  // working while saves are paused (SAVES_PAUSED blocks tx()).
  const [found] = await sql()`select key from app_secrets where name = ${name}`;
  if (found) return found.key as string;
  return tx(async (t) => {
    await t`insert into app_secrets (name, key) values (${name}, ${candidate}) on conflict (name) do nothing`;
    const [row] = await t`select key from app_secrets where name = ${name}`;
    return row.key as string;
  });
}
