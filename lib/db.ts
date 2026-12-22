import { promises as fs } from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { buildDemoData } from "./demoData.mjs";

// Storage used by every store (bookings, fleet, fares, trip log, vendors,
// company, driver app) and every upload (car photos, logo, vendor documents,
// meter and receipt photos). Two backends, picked automatically:
//
//  - Redis (Upstash REST) when KV_REST_API_URL + KV_REST_API_TOKEN (set by
//    Vercel's "Upstash for Redis" integration) or UPSTASH_REDIS_REST_URL +
//    UPSTASH_REDIS_REST_TOKEN are present. Needed on Vercel/serverless, where
//    the filesystem can't be written.
//  - JSON files in data/ otherwise (local development, VPS, Docker).
//  - Demo mode: on Vercel with no Redis connected, JSON files in the
//    function's temporary folder, filled with the demo data (lib/demoData.mjs)
//    on first use. Lets the live site be tried with no setup, but each server
//    instance has its own copy and it resets on restarts/redeploys — connect
//    Redis before using the site for real.

//
// Postgres (STORAGE=postgres + DATABASE_URL) replaces all of the above for data:
// every store module (lib/store.ts, lib/vendors.ts, …) then hands its calls to
// lib/pg/*, and jsonFile() is not used. It is opt-in on purpose: connecting a
// database in Vercel sets DATABASE_URL straight away, and the site must not switch
// to an empty database before the data is imported (scripts/import-to-postgres.mjs).
//
// Uploads go to Vercel Blob (private store) when BLOB_READ_WRITE_TOKEN is set,
// else to Redis or data/ as before.

const REDIS_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
export const usingPostgres = process.env.STORAGE === "postgres";
// Blob only together with Postgres: connecting a Blob store must not hide the
// uploads the live Redis/data site already has (they are copied across by
// scripts/import-to-postgres.mjs at the switch).
// Neon Object Storage (S3-compatible; the AWS_* variables the Neon integration
// sets) is preferred: its files branch together with the database, so a test
// branch never touches live files. Vercel Blob is the fallback.
export const usingNeonFiles =
  usingPostgres && !!(process.env.AWS_ENDPOINT_URL_S3 && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
export const FILES_BUCKET = process.env.FILES_BUCKET || "dumraoncab-files";
export const usingBlob = usingPostgres && !usingNeonFiles && !!process.env.BLOB_READ_WRITE_TOKEN;
export const usingRedis = !usingPostgres && !!(REDIS_URL && REDIS_TOKEN);
const redisUploads = !usingNeonFiles && !usingBlob && !!(REDIS_URL && REDIS_TOKEN);
export const demoStorage = !usingPostgres && !usingRedis && !!process.env.VERCEL;

// SAVES_PAUSED=1: every write (both backends, and uploads) fails with this
// message while reads keep working. Used for the few minutes of moving the
// data to Postgres, so nothing (a website booking, a driver's trip step) is
// written to the old store after it was copied.
export const savesPaused = process.env.SAVES_PAUSED === "1";
export const PAUSED_MESSAGE = "Saving is paused for a few minutes for maintenance. Please try again shortly.";
const pausedError = () => Promise.reject(new Error(PAUSED_MESSAGE));

export const DATA_DIR = demoStorage ? path.join(os.tmpdir(), "dumraoncab-data") : path.join(process.cwd(), "data");

// Demo mode: put the demo data in place once per server instance.
let demoReady: Promise<void> | null = null;
function ensureDemoData(): Promise<void> {
  if (!demoStorage) return Promise.resolve();
  demoReady ??= (async () => {
    const marker = path.join(DATA_DIR, "bookings.json");
    if (await fs.access(marker).then(() => true, () => false)) return;
    const { vendors, bookings, journal, docs } = buildDemoData();
    await fs.mkdir(path.join(DATA_DIR, "vendor-docs"), { recursive: true });
    for (const d of docs) await fs.writeFile(path.join(DATA_DIR, "vendor-docs", d.name), d.bytes);
    await fs.writeFile(path.join(DATA_DIR, "vendors.json"), JSON.stringify(vendors));
    await fs.writeFile(path.join(DATA_DIR, "journal.json"), JSON.stringify(journal));
    await fs.writeFile(marker, JSON.stringify(bookings)); // last: marks the set complete
  })().catch((err) => {
    demoReady = null;
    throw err;
  });
  return demoReady;
}
export const PREFIX = "dc:"; // keeps this app's keys apart if the database is shared

// Redis is configured (used by lib/rateLimit.ts for counters when Postgres is off).
export const redisConfigured = !!(REDIS_URL && REDIS_TOKEN);

export async function redis<T = unknown>(...command: (string | number)[]): Promise<T> {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  const data = (await res.json().catch(() => null)) as { result?: T; error?: string } | null;
  if (!res.ok || !data || data.error) throw new Error(`Redis ${command[0]} failed: ${data?.error ?? res.status}`);
  return data.result as T;
}

// One write queue per file, shared across module copies (Next can load a module
// more than once — pages, actions and route handlers are bundled separately).
const queues: Map<string, Promise<unknown>> = ((globalThis as Record<string, unknown>).__dcQueues ??= new Map()) as Map<
  string,
  Promise<unknown>
>;

function queued<R>(key: string, run: () => Promise<R>): Promise<R> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(run);
  queues.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

// Serverless instances don't share memory, so Redis writes also take a short
// lock in Redis itself (released when done, expires after 30 s if a crash).
// Released with a compare-and-delete script, so a slow writer whose lock already
// expired can't delete the lock someone else now holds.
const RELEASE = 'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';
async function withRedisLock<R>(key: string, run: () => Promise<R>): Promise<R> {
  const lock = `${PREFIX}lock:${key}`;
  const id = randomUUID();
  for (let i = 0; ; i++) {
    if ((await redis("SET", lock, id, "NX", "PX", 30000)) === "OK") break;
    if (i > 100) throw new Error("The data is busy. Try again in a moment.");
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
  }
  try {
    return await run();
  } finally {
    await redis("EVAL", RELEASE, 1, lock, id).catch(() => {});
  }
}

// JSON files: the in-memory queue only orders writes inside one Node process.
// Several processes sharing data/ (PM2 cluster, two containers) also take a lock
// file next to the data file. A lock left by a crashed process is broken after 30 s.
const STALE_LOCK_MS = 30000;
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
async function withFileLock<R>(file: string, run: () => Promise<R>): Promise<R> {
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(lock), { recursive: true });
  for (let i = 0; ; i++) {
    try {
      const h = await fs.open(lock, "wx");
      await h.close();
      break;
    } catch (err) {
      // Windows reports a lock file that is being deleted as EPERM/EACCES: busy too.
      if (!BUSY.has((err as NodeJS.ErrnoException).code ?? "") && (err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const age = await fs.stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_LOCK_MS) {
        await fs.rm(lock, { force: true });
        continue;
      }
      if (i > 400) throw new Error("The data is busy. Try again in a moment.");
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
    }
  }
  try {
    return await run();
  } finally {
    await fs.rm(lock, { force: true }).catch(() => {});
  }
}

export function jsonFile<T>(name: string, fallback: () => T) {
  const file = path.join(DATA_DIR, name);
  const key = `${PREFIX}json:${name}`;

  async function read(): Promise<T> {
    if (usingRedis) {
      const raw = await redis<string | null>("GET", key);
      return raw == null ? fallback() : (JSON.parse(raw) as T);
    }
    await ensureDemoData();
    for (let i = 0; ; i++) {
      try {
        return JSON.parse(await fs.readFile(file, "utf8")) as T;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        // Windows: the file is being swapped in by another process's write — retry.
        if (BUSY.has(code) && i < 50) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }
        // Missing file = nothing saved yet. A corrupt file must NOT read as empty,
        // or the next write would silently wipe the data.
        if (code === "ENOENT") return fallback();
        throw err;
      }
    }
  }

  async function write(data: T): Promise<void> {
    if (usingRedis) {
      await redis("SET", key, JSON.stringify(data));
      return;
    }
    await fs.mkdir(DATA_DIR, { recursive: true });
    // Write-then-rename so a crash mid-write never leaves a truncated file.
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
    // On Windows the rename fails for a moment while another process is reading the file.
    for (let i = 0; ; i++) {
      try {
        await fs.rename(tmp, file);
        break;
      } catch (err) {
        if (!BUSY.has((err as NodeJS.ErrnoException).code ?? "") || i > 50) throw err;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }

  const locked = <R>(run: () => Promise<R>): Promise<R> =>
    savesPaused ? pausedError() : queued(file, () => (usingRedis ? withRedisLock(name, run) : withFileLock(file, run)));

  // Serialised read-modify-write: `fn` edits the data in place and the result
  // is saved atomically.
  function mutate<R>(fn: (data: T) => R | Promise<R>): Promise<R> {
    return locked(async () => {
      const data = await read();
      const result = await fn(data);
      await write(data);
      return result;
    });
  }

  function replace(next: T): Promise<void> {
    return locked(() => write(next));
  }

  return { read, mutate, replace };
}

/* --------------------------------- uploads --------------------------------- */
// Uploaded files by folder: "uploads" (public photos, served by /uploads/[file])
// and "vendor-docs" (private, served to staff by /admin/vendor-docs/[file]).
// Names are random UUIDs chosen by the caller.

export type UploadFolder = "uploads" | "vendor-docs";

// Vercel Blob: one private store, pathname "<folder>/<name>". Nothing is served
// from Blob URLs directly; /uploads/[file] and /admin/vendor-docs/[file] read
// the bytes server-side, so vendor documents stay staff-only.
const BLOB_TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf" };
// Names are always server-made "<uuid>.<ext>". Checked here too, so no caller
// can ever steer a path into the other folder (e.g. "../vendor-docs/…").
const UPLOAD_NAME = /^[a-f0-9-]{36}\.(jpg|png|webp|pdf)$/;
function blobPath(folder: UploadFolder, name: string): string {
  if (!UPLOAD_NAME.test(name)) throw new Error("Invalid upload name.");
  return `${folder}/${name}`;
}

// Neon Object Storage: one private bucket (FILES_BUCKET), key "<folder>/<name>",
// path-style addressing as Neon requires. Credentials, endpoint and region come
// from the standard AWS_* variables. Never served from bucket URLs directly.
type S3 = import("@aws-sdk/client-s3").S3Client;
const s3State = globalThis as { __dcS3?: Promise<S3> };
const s3 = () =>
  (s3State.__dcS3 ??= import("@aws-sdk/client-s3").then(({ S3Client }) => new S3Client({ forcePathStyle: true })));
const s3Missing = (err: unknown, ...names: string[]) =>
  !!err && typeof err === "object" && (names.includes((err as { name?: string }).name ?? "") || (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404);

async function s3Put(key: string, bytes: Buffer, contentType: string): Promise<void> {
  const { PutObjectCommand, CreateBucketCommand } = await import("@aws-sdk/client-s3");
  const client = await s3();
  const put = () => client.send(new PutObjectCommand({ Bucket: FILES_BUCKET, Key: key, Body: bytes, ContentType: contentType }));
  try {
    await put();
  } catch (err) {
    if (!s3Missing(err, "NoSuchBucket")) throw err;
    // First upload on a new database branch: create the (private) bucket, then retry.
    await client.send(new CreateBucketCommand({ Bucket: FILES_BUCKET })).catch((e) => {
      if (!["BucketAlreadyOwnedByYou", "BucketAlreadyExists"].includes((e as { name?: string }).name ?? "")) throw e;
    });
    await put();
  }
}

async function s3Get(key: string): Promise<Buffer | null> {
  const { GetObjectCommand } = await import("@aws-sdk/client-s3");
  try {
    const res = await (await s3()).send(new GetObjectCommand({ Bucket: FILES_BUCKET, Key: key }));
    return res.Body ? Buffer.from(await res.Body.transformToByteArray()) : null;
  } catch (err) {
    if (s3Missing(err, "NoSuchKey", "NoSuchBucket", "NotFound")) return null;
    throw err;
  }
}

export async function putUpload(folder: UploadFolder, name: string, bytes: Buffer): Promise<void> {
  if (savesPaused) return pausedError();
  if (usingNeonFiles) {
    await s3Put(blobPath(folder, name), bytes, BLOB_TYPES[name.split(".").pop() ?? ""] ?? "application/octet-stream");
    return;
  }
  if (usingBlob) {
    const { put } = await import("@vercel/blob");
    await put(blobPath(folder, name), bytes, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: BLOB_TYPES[name.split(".").pop() ?? ""] ?? "application/octet-stream",
    });
    return;
  }
  if (usingPostgres && process.env.VERCEL && !redisUploads) {
    throw new Error("Uploads need file storage: connect Neon Object Storage (AWS_* variables) or a Vercel Blob store.");
  }
  if (redisUploads) {
    await redis("SET", `${PREFIX}file:${folder}:${name}`, bytes.toString("base64"));
    return;
  }
  await fs.mkdir(path.join(DATA_DIR, folder), { recursive: true });
  await fs.writeFile(path.join(DATA_DIR, folder, name), bytes);
}

// The file's bytes, or null when it doesn't exist.
export async function getUpload(folder: UploadFolder, name: string): Promise<Buffer | null> {
  if (usingNeonFiles) return s3Get(blobPath(folder, name));
  if (usingBlob) {
    const { get, BlobNotFoundError } = await import("@vercel/blob");
    try {
      const res = await get(blobPath(folder, name), { access: "private" });
      if (!res || res.statusCode !== 200) return null;
      return Buffer.from(await new Response(res.stream).arrayBuffer());
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw err;
    }
  }
  if (redisUploads) {
    const b64 = await redis<string | null>("GET", `${PREFIX}file:${folder}:${name}`);
    return b64 == null ? null : Buffer.from(b64, "base64");
  }
  await ensureDemoData();
  try {
    return await fs.readFile(path.join(DATA_DIR, folder, name));
  } catch {
    return null;
  }
}

export async function removeUpload(folder: UploadFolder, name: string): Promise<void> {
  if (savesPaused) return pausedError();
  if (usingNeonFiles) {
    if (!UPLOAD_NAME.test(name)) return; // never one of ours: nothing to delete
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    await (await s3()).send(new DeleteObjectCommand({ Bucket: FILES_BUCKET, Key: blobPath(folder, name) })).catch(() => {});
    return;
  }
  if (usingBlob) {
    if (!UPLOAD_NAME.test(name)) return; // never one of ours: nothing to delete
    const { del } = await import("@vercel/blob");
    await del(blobPath(folder, name)).catch(() => {});
    return;
  }
  if (redisUploads) {
    await redis("DEL", `${PREFIX}file:${folder}:${name}`).catch(() => {});
    return;
  }
  await fs.rm(path.join(DATA_DIR, folder, name), { force: true }).catch(() => {});
}
