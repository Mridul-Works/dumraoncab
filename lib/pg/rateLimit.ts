import { sql } from "./client";

// Postgres side of lib/rateLimit.ts (table rate_limits, db/migrations/0002).
// Single statements, not tx(): counting must keep working while saves are
// paused, and each statement is atomic on its own.

export type Window = { count: number; resetAt: number };

const none = (): Window => ({ count: 0, resetAt: 0 });

// Adds one hit and returns the count in the current window. The window starts
// at the first hit and lasts windowMs; a hit after it ends starts a new one.
export async function bump(key: string, windowMs: number): Promise<Window> {
  const ms = Math.max(1, Math.round(windowMs));
  const [r] = await sql()<{ hits: number; expires_at: Date }[]>`
    insert into rate_limits (key, hits, started_at, expires_at)
    values (${key}, 1, now(), now() + ${ms} * interval '1 millisecond')
    on conflict (key) do update set
      hits       = case when rate_limits.expires_at <= now() then 1 else rate_limits.hits + 1 end,
      started_at = case when rate_limits.expires_at <= now() then now() else rate_limits.started_at end,
      expires_at = case when rate_limits.expires_at <= now() then now() + ${ms} * interval '1 millisecond' else rate_limits.expires_at end
    returning hits, expires_at`;
  // Now and then, clear counters that ended over an hour ago.
  if (Math.random() < 0.02) await sql()`delete from rate_limits where expires_at < now() - interval '1 hour'`.catch(() => {});
  return { count: r.hits, resetAt: new Date(r.expires_at).getTime() };
}

// The current window without adding a hit (count 0 when none is running).
export async function peek(key: string): Promise<Window> {
  const [r] = await sql()<{ hits: number; expires_at: Date }[]>`
    select hits, expires_at from rate_limits where key = ${key} and expires_at > now()`;
  return r ? { count: r.hits, resetAt: new Date(r.expires_at).getTime() } : none();
}

export async function clear(key: string): Promise<void> {
  await sql()`delete from rate_limits where key = ${key}`;
}
