import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { demoStorage, jsonFile, usingPostgres } from "./db";
import { storedSecret } from "./pg/settings";
import { bump, clear, clientIp, peek } from "./rateLimit";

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
    // The store keeps the first key (mutate() is serialised, app_secrets insert
    // does nothing on a conflict), so two first requests can't make two keys.
    const hex = usingPostgres
      ? await storedSecret("admin-secret", randomBytes(32).toString("hex"))
      : ((await secretDb.read()).key ?? (await secretDb.mutate((s) => (s.key ||= randomBytes(32).toString("hex")))));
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
// Figma 1.2: "Incorrect email or password. 4 tries left." Five tries from one
// address lock sign-in from it for 15 minutes. The counts live in the shared
// rate-limit store (Postgres, Redis or memory, see lib/rateLimit.ts), so every
// server instance sees them and a restart doesn't clear them.
// Each attempt is counted before its password is checked (claimSignInAttempt),
// so parallel guesses can't all pass the limit at once.
export const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;
// The address comes from X-Forwarded-For, which a client can fake to dodge the
// per-address lock. So also cap attempts across all addresses: past 30 in
// 15 minutes, sign-in pauses for everyone until the window clears. Only attempts
// from addresses under their own limit count here, so one address can't fill it.
// A browser that signed in before (device cookie) still gets through this cap.
const GLOBAL_MAX = 30;
const IP_KEY = async () => `admin-login:ip:${clientIp(await headers())}`;
const ALL_KEY = "admin-login:all";

// When this address may try again (ms timestamp), or 0 when it isn't locked.
// Read only, for the login page. Figma 1.8: the button reads "Try again at 10:05 AM".
// When several limits apply, the latest one, so the button doesn't wake too early.
export async function lockedUntil(): Promise<number> {
  const [all, ip] = await Promise.all([peek(ALL_KEY), IP_KEY().then(peek)]);
  let until = ip.count >= MAX_TRIES ? ip.resetAt : 0;
  if (all.count >= GLOBAL_MAX) {
    const device = await knownDevice();
    if (device == null) until = Math.max(until, all.resetAt);
    else {
      const d = await peek(DEVICE_KEY(device));
      if (d.count >= DEVICE_MAX) until = Math.max(until, d.resetAt);
    }
  }
  return until;
}

// Figma 1.8 inline error: "Too many wrong tries. Paused for 15 minutes."
export function pausedMessage(until: number): string {
  const min = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return `Too many wrong tries. Paused for ${min} ${min === 1 ? "minute" : "minutes"}.`;
}

// Call before checking the password. Counts this attempt against the address
// first; an address over its own limit is refused without touching the overall
// counter. Otherwise the overall counter is bumped, and an attempt over the
// overall cap is refused unless the browser has a valid device cookie.
// `left` = tries left from this address after this attempt; `until` = when its window ends (ms).
// A known device past the overall cap gets its own small budget (DEVICE_MAX per
// window), so a copied device cookie can't open unlimited guessing.
export async function claimSignInAttempt(): Promise<{ ok: true; left: number; until: number } | { ok: false; until: number }> {
  const ip = await bump(await IP_KEY(), LOCK_MS);
  if (ip.count > MAX_TRIES) return { ok: false, until: ip.resetAt };
  const all = await bump(ALL_KEY, LOCK_MS);
  let left = Math.max(0, MAX_TRIES - ip.count);
  let until = ip.resetAt;
  if (all.count >= GLOBAL_MAX) {
    const device = await knownDevice();
    if (device == null) {
      if (all.count > GLOBAL_MAX) return { ok: false, until: Math.max(ip.resetAt, all.resetAt) };
      // This attempt is the last one before the overall pause.
      left = 0;
      until = Math.max(ip.resetAt, all.resetAt);
    } else {
      const d = await bump(DEVICE_KEY(device), LOCK_MS);
      if (d.count > DEVICE_MAX) return { ok: false, until: Math.max(ip.resetAt, d.resetAt) };
      if (d.count === DEVICE_MAX) {
        left = 0;
        until = Math.max(ip.resetAt, d.resetAt);
      }
    }
  }
  return { ok: true, left, until };
}

/* ------------------------------- known device ------------------------------- */
// After a correct password, the browser gets dc_admin_device (90 days). Its value
// is "issuedAtMs.hmac", the HMAC made with the server signing key over the email
// and issue time. Changing the key invalidates every device cookie. Without a
// server key (demo storage) no cookie is set or honoured. Only the overall cap is
// bypassed by it; the per-address limit still applies.
const DEVICE_COOKIE = "dc_admin_device";
const DEVICE_DAYS = 90;
const DEVICE_MAX = 10; // tries per 15 minutes for one known device while the overall cap is hit
const DEVICE_KEY = (issuedAt: number) => `admin-login:device:${issuedAt}`;

async function deviceTag(issuedAt: number): Promise<string | null> {
  const key = await serverKey();
  return key ? sign(key, `admin-device:${EMAIL}:${issuedAt}`) : null;
}

// Call after a correct password (login): remembers this browser as a known device.
export async function rememberDevice(): Promise<void> {
  const issuedAt = Date.now();
  const tag = await deviceTag(issuedAt);
  if (!tag) return;
  (await cookies()).set(DEVICE_COOKIE, `${issuedAt}.${tag}`, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: DEVICE_DAYS * 24 * 60 * 60,
  });
}

// The device cookie's issue time when it is valid (it identifies the device for
// its own budget), or null.
async function knownDevice(): Promise<number | null> {
  const [at, tag] = ((await cookies()).get(DEVICE_COOKIE)?.value ?? "").split(".");
  const issuedAt = Number(at);
  const now = Date.now();
  if (!tag || !Number.isSafeInteger(issuedAt) || issuedAt > now || now - issuedAt > DEVICE_DAYS * 24 * 60 * 60 * 1000) return null;
  const want = await deviceTag(issuedAt);
  return want && safeEqual(tag, want) ? issuedAt : null;
}

export async function clearFailedSignIns(): Promise<void> {
  await clear(await IP_KEY());
}

export async function endSession(): Promise<void> {
  const jar = await cookies();
  jar.delete(ADMIN_COOKIE);
  // Signing out also forgets the device (a shared computer shouldn't keep it).
  jar.delete(DEVICE_COOKIE);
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
