import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { demoStorage, jsonFile } from "./db";
import { DEMO_DRIVER_MOBILE } from "./demoData.mjs";

// Driver app sign-in (Figma 10.2–10.5): mobile number + 6-digit one-time code.
//
// There is no SMS provider in this project, so the code is delivered honestly:
//  - development: printed to the server console and shown on the code screen
//    in a small "Dev only" note;
//  - production: POSTed as JSON { mobile, code } to DRIVER_OTP_WEBHOOK (your SMS
//    gateway or a small relay). Without it, sign-in shows "SMS is not set up".
//  - demo (no SMS yet): set DRIVER_DEMO_CODE=123456 (any 6 digits). Every
//    number then gets that fixed code, shown on the code screen. Anyone who
//    knows it can sign in as any driver, so use it only for demos/previews and
//    remove it once SMS is set up.
// Only a hash of the code is stored (data/driver-otp.json), with an expiry.
// Sessions are an HMAC-signed httpOnly cookie. The key is DRIVER_SESSION_SECRET,
// or a random key created once and kept in data/driver-secret.key.

export const DRIVER_COOKIE = "dc_driver";
const SESSION_DAYS = 30;
const CODE_MINUTES = 10;
const RESEND_SECONDS = 30;
export const MAX_TRIES = 3; // Figma 10.4: after 3 wrong tries a new code is needed
const MAX_SENDS_PER_HOUR = 5;

const isDev = process.env.NODE_ENV !== "production";
const WEBHOOK = process.env.DRIVER_OTP_WEBHOOK || "";
const DEMO_CODE = /^\d{6}$/.test(process.env.DRIVER_DEMO_CODE ?? "") ? process.env.DRIVER_DEMO_CODE! : "";
// Show the code on screen when it isn't sent by SMS (development or demo mode).
export const SHOW_CODE_ON_SCREEN = !WEBHOOK && (isDev || !!DEMO_CODE);

// Demo shortcut: typing 111 as the mobile number signs straight in as the demo
// driver (Kishor Kumar, 95256 66262), no code. On by default so the app can be
// tried with no setup; switches itself off once real SMS (DRIVER_OTP_WEBHOOK)
// is set up, or with DRIVER_DEMO_SHORTCUT=off. Anyone who knows it can open
// the demo driver's account, so turn it off before real drivers use the app.
export const DEMO_SHORTCUT = !WEBHOOK && process.env.DRIVER_DEMO_SHORTCUT !== "off";
export const isDemoShortcut = (input: string) => DEMO_SHORTCUT && input.replace(/\D/g, "") === "111";
export const DEMO_MOBILE = DEMO_DRIVER_MOBILE;

// Last 10 digits of an Indian mobile number, or "" when it isn't one.
export function mobileDigits(input: string): string {
  let d = input.replace(/\D/g, "");
  // Drop country code / trunk prefixes, even doubled ("+91 +91 …", "091 …").
  while (d.length > 10 && (d.startsWith("91") || d.startsWith("0"))) d = d.startsWith("0") ? d.slice(1) : d.slice(2);
  return /^[6-9]\d{9}$/.test(d) ? d : "";
}

// "9835122408" → "+91 98351 22408"
export const showMobile = (ten: string) => `+91 ${ten.slice(0, 5)} ${ten.slice(5)}`;

/* ------------------------------- secrets ------------------------------- */

let cachedKey: Buffer | null = null;
const secretDb = jsonFile<{ key?: string }>("driver-secret.json", () => ({}));

async function sessionKey(): Promise<Buffer> {
  if (cachedKey) return cachedKey;
  const env = process.env.DRIVER_SESSION_SECRET;
  if (env) {
    cachedKey = createHash("sha256").update(`dc-driver:${env}`).digest();
    return cachedKey;
  }
  // Demo storage on Vercel is per server instance, so a stored key would differ
  // between instances and sign drivers out at random; use a secret the whole
  // deployment shares instead.
  const shared = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_PASSWORD;
  if (demoStorage) {
    cachedKey = createHash("sha256")
      .update(`dc-driver-demo:${shared || `${process.env.VERCEL_PROJECT_ID ?? ""}:${process.env.VERCEL_GIT_REPO_ID ?? ""}`}`)
      .digest();
    return cachedKey;
  }
  // Created once and kept in the store (data/driver-secret.json or Redis);
  // mutate() is serialised, so two first requests can't make two keys.
  const hex = await secretDb.mutate((s) => (s.key ||= randomBytes(32).toString("hex")));
  cachedKey = Buffer.from(hex, "hex");
  return cachedKey;
}

const hmac = (key: Buffer, s: string) => createHmac("sha256", key).update(s).digest("base64url");

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/* --------------------------------- codes --------------------------------- */

type OtpRecord = {
  hash: string; // HMAC of mobile:code
  expires: number; // ms
  tries: number; // wrong tries so far
  sentAt: number; // ms, for the resend timer
  sends: number[]; // ms of recent sends (rate limit)
};

const otpDb = jsonFile<Record<string, OtpRecord>>("driver-otp.json", () => ({}));

export type SendResult =
  | { ok: true; devCode?: string; resendIn: number }
  | { ok: false; error: string; resendIn?: number; blockedMin?: number };

// Figma 10.5 Too many codes asked: minutes until the oldest of the last hour's
// sends drops out of the hourly limit (0 = a code may be sent).
function blockedMinutes(sends: number[] | undefined, now: number): number {
  const recent = (sends ?? []).filter((t) => now - t < 60 * 60 * 1000);
  if (recent.length < MAX_SENDS_PER_HOUR) return 0;
  return Math.max(1, Math.ceil((Math.min(...recent) + 60 * 60 * 1000 - now) / 60000));
}

export async function sendBlockedMinutes(input: string): Promise<number> {
  return blockedMinutes((await otpDb.read())[mobileDigits(input)]?.sends, Date.now());
}

async function deliver(mobile: string, code: string): Promise<string | null> {
  if (WEBHOOK) {
    try {
      const res = await fetch(WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mobile: `+91${mobile}`, code }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return "We could not send the SMS. Try again in a minute.";
      return null;
    } catch {
      return "We could not send the SMS. Try again in a minute.";
    }
  }
  if (DEMO_CODE) return null;
  if (isDev) {
    console.log(`[driver-app] Sign-in code for +91 ${mobile}: ${code} (dev only — set DRIVER_OTP_WEBHOOK to send real SMS)`);
    return null;
  }
  return "SMS is not set up yet, so we can't send a code. Please call the office.";
}

export async function sendCode(input: string): Promise<SendResult> {
  const mobile = mobileDigits(input);
  if (!mobile) return { ok: false, error: "Enter a 10-digit Indian mobile number." };

  const now = Date.now();
  const prev = (await otpDb.read())[mobile];
  if (prev && now - prev.sentAt < RESEND_SECONDS * 1000) {
    return { ok: false, error: "A code was just sent. Wait a few seconds.", resendIn: Math.ceil((prev.sentAt + RESEND_SECONDS * 1000 - now) / 1000) };
  }
  const recent = (prev?.sends ?? []).filter((t) => now - t < 60 * 60 * 1000);
  const blockedMin = blockedMinutes(recent, now);
  if (blockedMin) return { ok: false, error: `Too many codes asked. Ask again in ${blockedMin} ${blockedMin === 1 ? "minute" : "minutes"}.`, blockedMin };

  const code = !WEBHOOK && DEMO_CODE ? DEMO_CODE : String(randomInt(0, 1_000_000)).padStart(6, "0");
  const failed = await deliver(mobile, code);
  if (failed) return { ok: false, error: failed };

  const key = await sessionKey();
  await otpDb.mutate((all) => {
    // Drop long-expired records so the file stays small.
    for (const [m, r] of Object.entries(all)) if (r.expires < now - 24 * 60 * 60 * 1000) delete all[m];
    all[mobile] = { hash: hmac(key, `${mobile}:${code}`), expires: now + CODE_MINUTES * 60 * 1000, tries: 0, sentAt: now, sends: [...recent, now] };
  });
  return { ok: true, resendIn: RESEND_SECONDS, ...(SHOW_CODE_ON_SCREEN ? { devCode: code } : {}) };
}

export type VerifyResult = { ok: true } | { ok: false; error: string; triesLeft: number };

export async function verifyCode(input: string, code: string): Promise<VerifyResult> {
  const mobile = mobileDigits(input);
  if (!mobile || !/^\d{6}$/.test(code)) return { ok: false, error: "Enter the 6-digit code.", triesLeft: MAX_TRIES };
  // Demo code works on any server instance, without a stored record.
  if (!WEBHOOK && DEMO_CODE && safeEqual(code, DEMO_CODE)) return { ok: true };
  const key = await sessionKey();
  const now = Date.now();

  const result = await otpDb.mutate((all): VerifyResult => {
    const r = all[mobile];
    if (!r || r.tries >= MAX_TRIES) return { ok: false, error: "This code can’t be used any more. Send a new code.", triesLeft: 0 };
    if (r.expires < now) return { ok: false, error: "This code has expired. Send a new code.", triesLeft: 0 };
    if (!safeEqual(r.hash, hmac(key, `${mobile}:${code}`))) {
      r.tries += 1;
      const left = MAX_TRIES - r.tries;
      return {
        ok: false,
        error: left > 0 ? `Code did not match. ${left} ${left === 1 ? "try" : "tries"} left.` : "Code did not match. Send a new code.",
        triesLeft: left,
      };
    }
    delete all[mobile];
    return { ok: true };
  });
  // Slow down guessing a little.
  if (!result.ok) await new Promise((r) => setTimeout(r, 600));
  return result;
}

// Seconds until another code may be sent (code screen timer).
export async function resendWait(input: string): Promise<number> {
  const r = (await otpDb.read())[mobileDigits(input)];
  return r ? Math.max(0, Math.ceil((r.sentAt + RESEND_SECONDS * 1000 - Date.now()) / 1000)) : 0;
}

/* -------------------------------- sessions -------------------------------- */

export type DriverSession = { mobile: string; phone?: string }; // mobile = 10 digits; phone = this sign-in's phone id

export async function startDriverSession(mobile: string): Promise<void> {
  // The phone id is signed into the session itself, so deleting the
  // dc_driver_phone cookie can't get round "one phone at a time".
  const phone = await claimPhone(mobile);
  const payload = Buffer.from(JSON.stringify({ m: mobile, p: phone, exp: Date.now() + SESSION_DAYS * 86400000 })).toString("base64url");
  const token = `${payload}.${hmac(await sessionKey(), payload)}`;
  (await cookies()).set(DRIVER_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_DAYS * 86400,
  });
}

export async function endDriverSession(): Promise<void> {
  (await cookies()).delete(DRIVER_COOKIE);
  (await cookies()).delete(DRIVER_PHONE_COOKIE);
}

/* ---------------------------- one phone at a time ---------------------------- */

// Figma 10.55 "Signed in on another phone": signing in on a new phone signs
// the old one out. Every sign-in gets a random phone id (cookie
// dc_driver_phone) and the latest one per number is kept in
// data/driver-phones.json; a session whose phone id isn't the latest was
// replaced and is no longer valid. Off for the demo driver (everyone trying
// the demo shares it), on per-instance demo storage (instances would disagree
// and sign people out at random), and with DRIVER_ONE_PHONE=off. Sessions from
// before this existed (no phone id) stay valid until they expire (at most
// SESSION_DAYS). The id is carried in the signed session (and, for sessions
// signed before that, in the dc_driver_phone cookie).
export const DRIVER_PHONE_COOKIE = "dc_driver_phone";
type PhoneRecord = { id: string; at: number }; // at = ms of that sign-in
const phonesDb = jsonFile<Record<string, PhoneRecord>>("driver-phones.json", () => ({}));
const onePhone = (mobile: string) => process.env.DRIVER_ONE_PHONE !== "off" && !demoStorage && !(DEMO_SHORTCUT && mobile === DEMO_MOBILE);

async function claimPhone(mobile: string): Promise<string | undefined> {
  if (!onePhone(mobile)) return undefined;
  const id = randomBytes(16).toString("base64url");
  await phonesDb.mutate((all) => {
    all[mobile] = { id, at: Date.now() };
  });
  (await cookies()).set(DRIVER_PHONE_COOKIE, id, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_DAYS * 86400,
  });
  return id;
}

// When this phone's session was replaced by a sign-in on another phone: the
// time of that sign-in (ms). null = still the current phone.
async function phoneReplaced(mobile: string, signedPhone?: string): Promise<number | null> {
  if (!onePhone(mobile)) return null;
  const mine = signedPhone ?? (await cookies()).get(DRIVER_PHONE_COOKIE)?.value;
  if (!mine) return null;
  const latest = (await phonesDb.read())[mobile];
  return latest && !safeEqual(latest.id, mine) ? latest.at : null;
}

// The signed-out-by-another-phone state for 10.55: whose number and when the
// other phone signed in. null when the session is fine or simply missing.
export async function replacedSession(): Promise<{ mobile: string; at: string } | null> {
  const s = await signedSession();
  if (!s) return null;
  const at = await phoneReplaced(s.mobile, s.phone);
  return at == null ? null : { mobile: s.mobile, at: new Date(at).toISOString() };
}

export async function getDriverSession(): Promise<DriverSession | null> {
  const s = await signedSession();
  return s && (await phoneReplaced(s.mobile, s.phone)) == null ? s : null;
}

// The signed session cookie, without the one-phone check.
async function signedSession(): Promise<DriverSession | null> {
  const token = (await cookies()).get(DRIVER_COOKIE)?.value;
  if (!token) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig || !safeEqual(sig, hmac(await sessionKey(), payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof data?.exp !== "number" || data.exp < Date.now() || !mobileDigits(String(data.m))) return null;
    return { mobile: mobileDigits(String(data.m)), phone: typeof data.p === "string" ? data.p : undefined };
  } catch {
    return null;
  }
}

// Driver pages and actions: bounce to Welcome when signed out, or to 10.55
// when another phone signed in with this number.
export async function requireDriverSession(): Promise<DriverSession> {
  const s = await getDriverSession();
  if (!s) redirect((await replacedSession()) ? "/driver/signed-out" : "/driver/welcome");
  return s;
}
