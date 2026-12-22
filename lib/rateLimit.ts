import { PREFIX, redis, redisConfigured, usingPostgres } from "./db";
import * as pg from "./pg/rateLimit";

// Shared counters for throttling: wrong admin passwords, driver sign-in code
// requests, website booking requests. Each counter's window starts at its first
// hit and lasts windowMs. Stored in Postgres (STORAGE=postgres), else Redis,
// else this server's memory (local development: one process, so that's fine).
// On Vercel the first two are shared by every server instance and survive
// restarts, which per-process memory did not.

export type Window = { count: number; resetAt: number }; // resetAt: ms timestamp, 0 = no window running

const mem: Map<string, Window> = ((globalThis as Record<string, unknown>).__dcRate ??= new Map()) as Map<string, Window>;
const live = (w: Window | undefined) => (w && w.resetAt > Date.now() ? w : undefined);

// Keeps the memory map bounded: drops ended windows first, then the oldest
// per-address counters. Overall counters (keys ending ":all") are never
// dropped, so a flood of addresses can't reset them.
function prune() {
  const now = Date.now();
  for (const [k, w] of mem) if (w.resetAt <= now) mem.delete(k);
  for (const k of mem.keys()) {
    if (mem.size <= 9000) break;
    if (!k.endsWith(":all")) mem.delete(k);
  }
}

// Adds one hit; returns the count in the current window and when it ends.
export async function bump(key: string, windowMs: number): Promise<Window> {
  if (usingPostgres) return pg.bump(key, windowMs);
  if (redisConfigured) {
    const k = `${PREFIX}rl:${key}`;
    const count = await redis<number>("INCR", k);
    if (count === 1) await redis("PEXPIRE", k, Math.max(1, Math.round(windowMs)));
    let ttl = await redis<number>("PTTL", k);
    // A crash between INCR and PEXPIRE leaves a key with no expiry: give it one.
    if (ttl < 0) {
      await redis("PEXPIRE", k, Math.max(1, Math.round(windowMs)));
      ttl = windowMs;
    }
    return { count, resetAt: Date.now() + ttl };
  }
  const w = live(mem.get(key)) ?? { count: 0, resetAt: Date.now() + windowMs };
  w.count += 1;
  mem.set(key, w);
  if (mem.size > 10000) prune();
  return { ...w };
}

// The current window without adding a hit.
export async function peek(key: string): Promise<Window> {
  if (usingPostgres) return pg.peek(key);
  if (redisConfigured) {
    const k = `${PREFIX}rl:${key}`;
    const [raw, ttl] = await Promise.all([redis<string | null>("GET", k), redis<number>("PTTL", k)]);
    const count = Number(raw) || 0;
    return count && ttl > 0 ? { count, resetAt: Date.now() + ttl } : { count: 0, resetAt: 0 };
  }
  const w = live(mem.get(key));
  return w ? { ...w } : { count: 0, resetAt: 0 };
}

export async function clear(key: string): Promise<void> {
  if (usingPostgres) return pg.clear(key);
  if (redisConfigured) {
    await redis("DEL", `${PREFIX}rl:${key}`);
    return;
  }
  mem.delete(key);
}

// The caller's address as the hosting proxy reports it (Vercel overwrites
// X-Forwarded-For; a self-hosted proxy must replace it, not append). Every
// per-address limit is paired with an overall one.
// IPv6: one home or phone connection controls a whole /64 network (2^64
// addresses), so IPv6 callers are counted by their first four groups.
export function clientIp(h: Headers): string {
  const raw = (h.get("x-forwarded-for")?.split(",")[0] || h.get("x-real-ip") || "local").trim().slice(0, 64);
  if (!raw.includes(":") || /^[\d.]+:\d+$/.test(raw)) return raw.replace(/:\d+$/, ""); // IPv4, maybe with a port
  const mapped = /^(?:\[)?::ffff:(\d+\.\d+\.\d+\.\d+)(?:\])?(?::\d+)?$/i.exec(raw); // IPv4 written as IPv6
  if (mapped) return mapped[1];
  return ipv6Net(raw.replace(/^\[|\](:\d+)?$/g, ""));
}

// First four 16-bit groups of an IPv6 address, expanding "::" ("2001:db8::1" → "2001:db8:0:0").
function ipv6Net(addr: string): string {
  const a = addr.split("%")[0].toLowerCase();
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail !== undefined ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${groups.slice(0, 4).map((g) => g || "0").join(":")}::/64`;
}
