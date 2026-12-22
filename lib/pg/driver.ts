import { assertWritable, json, opt, sql, tx } from "./client";

// Postgres side of the driver app stores: lib/driverTrips.ts (prefs, sign-up
// drafts), lib/driverAuth.ts (sign-in codes, one-phone-at-a-time records).
// Types that belong to the lib modules stay there; this file maps rows to the
// same shapes, and the lib modules keep the rules (limits, seeds, merges).

// Per-driver app settings (driver_prefs), as DriverPrefs. Absent = NULL.
export type PrefsRow = {
  available?: boolean;
  seenApproved?: boolean;
  settingsDone?: boolean;
  carPhotos?: Record<string, Record<string, string>>;
};

// Sign-in code record (driver_otp), as OtpRecord. Times in epoch ms.
export type OtpRow = { hash: string; expires: number; tries: number; sentAt: number; sends: number[] };

// The phone that signed in last for a mobile (driver_phones), as PhoneRecord.
export type PhoneRow = { id: string; at: number };

/* ----------------------------------- prefs ----------------------------------- */

type PrefsDbRow = {
  available: boolean | null;
  seen_approved: boolean | null;
  settings_done: boolean | null;
  car_photos: Record<string, Record<string, string>> | null;
};

const prefsOf = (r: PrefsDbRow): PrefsRow => ({
  available: opt(r.available),
  seenApproved: opt(r.seen_approved),
  settingsDone: opt(r.settings_done),
  carPhotos: opt(r.car_photos),
});

export async function getPrefsRow(vendorId: string): Promise<PrefsRow> {
  const [r] = await sql()`select available, seen_approved, settings_done, car_photos from driver_prefs where vendor_id = ${vendorId}`;
  return r ? prefsOf(r as PrefsDbRow) : {};
}

// Read-modify-write under a row lock: the row is created first if missing, so
// the lock always has something to hold. `fn` edits the prefs in place, like
// the file store does; the edited prefs are returned.
export function setPrefsRow(vendorId: string, fn: (p: PrefsRow) => void): Promise<PrefsRow> {
  return tx(async (t) => {
    await t`insert into driver_prefs (vendor_id) values (${vendorId}) on conflict (vendor_id) do nothing`;
    const [r] = await t`select available, seen_approved, settings_done, car_photos from driver_prefs where vendor_id = ${vendorId} for no key update`;
    const p = prefsOf(r as PrefsDbRow);
    fn(p);
    await t`
      update driver_prefs
      set available = ${p.available ?? null},
          seen_approved = ${p.seenApproved ?? null},
          settings_done = ${p.settingsDone ?? null},
          car_photos = ${json(p.carPhotos)}
      where vendor_id = ${vendorId}`;
    return p;
  });
}

/* ----------------------------------- drafts ----------------------------------- */

export async function getDraftData<T>(mobile: string): Promise<T | undefined> {
  const [r] = await sql()`select data from driver_drafts where mobile = ${mobile}`;
  return r ? (r.data as T) : undefined;
}

// Read-modify-write of one draft. `edit` gets the stored draft (undefined when
// there is none) and returns the draft to save. A transaction-level advisory
// lock on the mobile makes the read and the write one step, since a missing
// row has nothing to lock.
export function editDraftData<T>(mobile: string, edit: (current: T | undefined) => T): Promise<T> {
  return tx(async (t) => {
    await t`select pg_advisory_xact_lock(hashtext('driver-draft'), hashtext(${mobile}))`;
    const [r] = await t`select data from driver_drafts where mobile = ${mobile}`;
    const next = edit(r ? (r.data as T) : undefined);
    await t`
      insert into driver_drafts (mobile, data, updated_at)
      values (${mobile}, ${json(next)}, now())
      on conflict (mobile) do update set data = excluded.data, updated_at = excluded.updated_at`;
    return next;
  });
}

export async function deleteDraftData(mobile: string): Promise<void> {
  assertWritable();
  await sql()`delete from driver_drafts where mobile = ${mobile}`;
}

/* ---------------------------------- sign-in codes ---------------------------------- */

type OtpDbRow = { hash: string; expires_at: Date; tries: number; sent_at: Date; sends: number[] };

const otpOf = (r: OtpDbRow): OtpRow => ({
  hash: r.hash,
  expires: new Date(r.expires_at).getTime(),
  tries: Number(r.tries),
  sentAt: new Date(r.sent_at).getTime(),
  sends: r.sends ?? [],
});

export async function readOtp(mobile: string): Promise<OtpRow | undefined> {
  const [r] = await sql()`select hash, expires_at, tries, sent_at, sends from driver_otp where mobile = ${mobile}`;
  return r ? otpOf(r as OtpDbRow) : undefined;
}

export type OtpLock = {
  cur: OtpRow | undefined; // the stored record, read under the lock
  save: (next: OtpRow | null) => Promise<void>; // null deletes the record
  prune: (beforeMs: number) => Promise<void>; // drops records that expired before this time
};

// Runs `fn` in one transaction holding this mobile's lock, so the limit check
// and the counter update can't interleave with another request for the same
// number. Nothing is written unless `fn` calls save or prune.
export function lockOtp<R>(mobile: string, fn: (lock: OtpLock) => Promise<R>): Promise<R> {
  return tx(async (t) => {
    await t`select pg_advisory_xact_lock(hashtext('driver-otp'), hashtext(${mobile}))`;
    const [r] = await t`select hash, expires_at, tries, sent_at, sends from driver_otp where mobile = ${mobile}`;
    return fn({
      cur: r ? otpOf(r as OtpDbRow) : undefined,
      save: async (next) => {
        if (!next) {
          await t`delete from driver_otp where mobile = ${mobile}`;
          return;
        }
        await t`
          insert into driver_otp (mobile, hash, expires_at, tries, sent_at, sends)
          values (${mobile}, ${next.hash}, ${new Date(next.expires)}, ${next.tries}, ${new Date(next.sentAt)}, ${json(next.sends)})
          on conflict (mobile) do update set
            hash = excluded.hash,
            expires_at = excluded.expires_at,
            tries = excluded.tries,
            sent_at = excluded.sent_at,
            sends = excluded.sends`;
      },
      prune: async (beforeMs) => {
        // skip locked: a concurrent send for another number holds its own row,
        // and waiting on it here could deadlock two sends that prune each other.
        await t`
          delete from driver_otp
          where mobile in (
            select mobile from driver_otp
            where expires_at < ${new Date(beforeMs)} and mobile <> ${mobile}
            for update skip locked
          )`;
      },
    });
  });
}

/* ---------------------------------- one phone ---------------------------------- */

export async function readPhone(mobile: string): Promise<PhoneRow | undefined> {
  const [r] = await sql()`select phone_id, claimed_at from driver_phones where mobile = ${mobile}`;
  return r ? { id: r.phone_id, at: new Date(r.claimed_at).getTime() } : undefined;
}

// One upsert: the latest sign-in wins.
export async function claimPhoneRow(mobile: string, id: string, at: number): Promise<void> {
  assertWritable();
  await sql()`
    insert into driver_phones (mobile, phone_id, claimed_at)
    values (${mobile}, ${id}, ${new Date(at)})
    on conflict (mobile) do update set phone_id = excluded.phone_id, claimed_at = excluded.claimed_at`;
}
