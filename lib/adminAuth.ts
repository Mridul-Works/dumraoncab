import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { demoStorage, jsonFile } from "./db";

const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number, opts: object) => Promise<Buffer>;

// Admin login works with no setup. This repo is public, so nothing here may let
// someone who reads the code sign in or forge a session:
//  - the built-in password is stored only as a slow scrypt hash ("salt:hash");
//  - without ADMIN_SESSION_SECRET, sessions are signed with a random key created
//    once and kept in the store (data/admin-secret.json or Redis). Only on Vercel
//    demo storage (no shared store) is the key derived from the password at login
//    and carried in the cookie, checked against a committed SHA-256 value.
// Environment variables override the built-ins (recommended in production):
//   ADMIN_EMAIL=admin@dumraoncab.com
//   ADMIN_PASSWORD=...          (plain password; takes priority over the hash)
//   ADMIN_SESSION_SECRET=...    (long random string)
const EMAIL = (process.env.ADMIN_EMAIL || "admin@dumraoncab.com").trim().toLowerCase();
const PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || "";

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const BUILTIN_SALT = "897d05de121838175d16f4ef65f7fd84";
const BUILTIN_HASH = "e59489c8dc52866dbf593bcb7749ef85dcb1b52042e90151149de1d1115aafc4";
// sha256(scrypt(password, "session:" + salt)) — lets us recognise the session key without storing it.
const BUILTIN_KEY_CHECK = "1e312a7c63cbdb5971c5d6ef8d6e4c96d1c710655850734e1602c6452ad2ea62";

export const ADMIN_COOKIE = "dc_admin";
const SESSION_DAYS = 7; // "Keep me signed in"
const SHORT_SESSION_HOURS = 12; // unticked: cookie ends with the browser, token after 12 h

// exp = when the session ends (ms); iat = when it started (ms, 0 on older tokens).
// The panel uses both to show Figma 1.6 "You were signed out" the moment it ends.
export type AdminSession = { email: string; exp: number; iat: number };

// What the sign-in form gets back (Figma 1.2 wrong password · 1.8 paused).
export type LoginState = { error?: string; email?: string; lockedUntil?: number } | undefined;

// "?next=" after sign-in (Figma 1.7): only an admin page on this site, never the
// login screen itself or another host ("//evil.com", "/\evil.com").
export function safeNext(next: unknown): string {
  if (typeof next !== "string" || next.length > 300) return "";
  if (!/^\/admin(?:[/?#]|$)/.test(next) || /^\/admin\/login(?:[/?#]|$)/.test(next)) return "";
  if (/[\\\s]/.test(next)) return "";
  return next;
}

// Constant-time compare for strings of any length.
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

// Async scrypt: a burst of wrong guesses must not block the whole server.
async function passwordOk(candidate: string): Promise<boolean> {
  if (PASSWORD) return safeEqual(candidate, PASSWORD);
  const actual = await scryptAsync(candidate, BUILTIN_SALT, 32, SCRYPT);
  return timingSafeEqual(actual, Buffer.from(BUILTIN_HASH, "hex"));
}

export async function credentialsMatch(email: string, password: string): Promise<boolean> {
  const emailOk = safeEqual(email.trim().toLowerCase(), EMAIL);
  const passOk = await passwordOk(password);
  return emailOk && passOk;
}

/* --------------------------------- sessions --------------------------------- */
// Token: payload.signature            when a server-side key exists (env secret or env password)
//        payload.signature.sessionKey when relying on the built-in hash (key checked against BUILTIN_KEY_CHECK)

// Signing key the server can produce on its own, or null if it has none.
let storedKey: Buffer | null = null;
const secretDb = jsonFile<{ key?: string }>("admin-secret.json", () => ({}));
async function serverKey(): Promise<Buffer | null> {
  if (SESSION_SECRET) return createHash("sha256").update(`dc-session:${SESSION_SECRET}`).digest();
  // Changing the password changes this key, signing every session out.
  if (PASSWORD) return createHash("sha256").update(`dc-session:${EMAIL}:${PASSWORD}`).digest();
  // Demo storage is per server instance, so a stored key would differ between
  // instances; fall back to the password-derived key carried in the cookie.
  if (demoStorage) return null;
  if (!storedKey) {
    // mutate() is serialised, so two first requests can't make two keys.
    const hex = await secretDb.mutate((s) => (s.key ||= randomBytes(32).toString("hex")));
    storedKey = Buffer.from(hex, "hex");
  }
  return storedKey;
}

function sign(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

async function sessionToken(email: string, password: string, remember: boolean): Promise<string> {
  const iat = Date.now();
  const exp = iat + (remember ? SESSION_DAYS * 24 : SHORT_SESSION_HOURS) * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ email, exp, iat })).toString("base64url");
  const key = await serverKey();
  if (key) return `${payload}.${sign(key, payload)}`;
  const derived = await scryptAsync(password, `session:${BUILTIN_SALT}`, 32, SCRYPT);
  return `${payload}.${sign(derived, payload)}.${derived.toString("base64url")}`;
}

// Call only after credentialsMatch() succeeded. `remember` = "Keep me signed in":
// a 7-day cookie; otherwise a browser-session cookie.
export async function startSession(email: string, password: string, remember = true): Promise<void> {
  const jar = await cookies();
  jar.set(ADMIN_COOKIE, await sessionToken(email.trim().toLowerCase(), password, remember), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    ...(remember ? { maxAge: SESSION_DAYS * 24 * 60 * 60 } : {}),
  });
}

/* ------------------------------ sign-in attempts ------------------------------ */
// Figma 1.2: "Incorrect email or password. 4 tries left." Five wrong tries from
// one address lock sign-in from it for 15 minutes. Kept in memory, so a server
// restart clears it — it slows guessing down, it is not an audit log.
export const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;
const attempts = new Map<string, { fails: number; first: number }>();
// The address comes from X-Forwarded-For, which a client can fake to dodge the
// per-address lock. So also cap wrong tries across all addresses: past 30 in
// 15 minutes, sign-in pauses for everyone until the window clears.
const GLOBAL_MAX = 30;
let globalFails: number[] = [];
const globalRecent = () => (globalFails = globalFails.filter((t) => Date.now() - t < LOCK_MS));

async function clientKey(): Promise<string> {
  const h = await headers();
  return (h.get("x-forwarded-for")?.split(",")[0] || h.get("x-real-ip") || "local").trim();
}

function current(key: string) {
  const a = attempts.get(key);
  if (a && Date.now() - a.first > LOCK_MS) {
    attempts.delete(key);
    return undefined;
  }
  return a;
}

// When this address may try again (ms timestamp), or 0 when it isn't locked.
// Figma 1.8: the button reads "Try again at 10:05 AM".
export async function lockedUntil(): Promise<number> {
  const recent = globalRecent();
  if (recent.length >= GLOBAL_MAX) return recent[0] + LOCK_MS;
  const a = current(await clientKey());
  if (!a || a.fails < MAX_TRIES) return 0;
  return a.first + LOCK_MS;
}

// Figma 1.8 inline error: "Too many wrong tries. Paused for 15 minutes."
export function pausedMessage(until: number): string {
  const min = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return `Too many wrong tries. Paused for ${min} ${min === 1 ? "minute" : "minutes"}.`;
}

// Record a wrong password; returns how many tries are left.
export async function recordFailedSignIn(): Promise<number> {
  const key = await clientKey();
  const a = current(key) ?? { fails: 0, first: Date.now() };
  a.fails += 1;
  attempts.set(key, a);
  globalFails.push(Date.now());
  if (attempts.size > 5000) attempts.delete(attempts.keys().next().value as string);
  return Math.max(0, MAX_TRIES - a.fails);
}

export async function clearFailedSignIns(): Promise<void> {
  attempts.delete(await clientKey());
}

export async function endSession(): Promise<void> {
  const jar = await cookies();
  jar.delete(ADMIN_COOKIE);
}

export async function getAdminSession(): Promise<AdminSession | null> {
  const token = (await cookies()).get(ADMIN_COOKIE)?.value;
  if (!token) return null;
  const [payload, sig, sessionKey] = token.split(".");
  if (!payload || !sig) return null;

  let key = await serverKey();
  if (!key) {
    if (!sessionKey) return null;
    key = Buffer.from(sessionKey, "base64url");
    if (!safeEqual(createHash("sha256").update(key).digest("hex"), BUILTIN_KEY_CHECK)) return null;
  } else if (sessionKey) {
    return null;
  }
  if (!safeEqual(sig, sign(key, payload))) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof data?.exp !== "number" || data.exp < Date.now() || data.email !== EMAIL) return null;
    return { email: data.email, exp: data.exp, iat: typeof data.iat === "number" ? data.iat : 0 };
  } catch {
    return null;
  }
}

export async function isAuthed(): Promise<boolean> {
  return (await getAdminSession()) !== null;
}

// For admin pages and Server Actions: bounce to the login screen when signed out.
export async function requireAdmin(): Promise<AdminSession> {
  const session = await getAdminSession();
  if (!session) redirect("/admin/login");
  return session;
}
