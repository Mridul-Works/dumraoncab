import { randomUUID } from "crypto";
import { counts, type DriverEntryInput, type EntryExpense, type EntryPayment, type EntrySource, type EntryStatus, type FixReason, type JournalRecord } from "../journalTypes";
import { fromDriver, KEEP_DELETED_MS, type EntryInput } from "../journalRules";
import { hhmm, iso, json, opt, orNull, sql, tx, type Tx } from "./client";
import { ensureFleet } from "./fleet";

// Postgres side of lib/journal.ts: journal_entries rows and vehicle_service_items.

// Ids are uuids; anything else can't match a row (the JSON store just finds nothing).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type EntryRow = {
  id: string;
  entry_date: string;
  car_id: string;
  booking_id: string | null;
  customer: string;
  from_place: string;
  to_place: string;
  km: number | null;
  fare: number;
  fuel: number;
  driver_cut: number;
  note: string;
  created_at: Date | string;
  updated_at: Date | string | null;
  phone: string | null;
  round_trip: boolean | null;
  pickup_time: string | null;
  driver: string | null;
  deleted_at: Date | string | null;
  odo_start: number | null;
  odo_end: number | null;
  odo_start_photo: string | null;
  odo_end_photo: string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  route_km: number | null;
  source: string | null;
  status: string | null;
  vendor_id: string | null;
  expenses: EntryExpense[] | null;
  payment: EntryPayment | null;
  fix_reason: string | null;
  fix_note: string | null;
  fix_item: string | null;
  submitted_at: Date | string | null;
  reviewed_at: Date | string | null;
};

const dropUndefined = <T extends object>(o: T): T => {
  for (const k of Object.keys(o)) if ((o as Record<string, unknown>)[k] === undefined) delete (o as Record<string, unknown>)[k];
  return o;
};

// journal_entries row → JournalRecord. NULL optional columns come back as absent fields.
function toRecord(r: EntryRow): JournalRecord {
  return dropUndefined({
    id: r.id,
    date: r.entry_date,
    carId: r.car_id,
    bookingId: opt(r.booking_id),
    customer: r.customer,
    from: r.from_place,
    to: r.to_place,
    km: opt(r.km),
    fare: r.fare,
    fuel: r.fuel,
    driverCut: r.driver_cut,
    note: r.note,
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at),
    phone: opt(r.phone),
    roundTrip: opt(r.round_trip),
    time: hhmm(r.pickup_time),
    driver: opt(r.driver),
    deletedAt: iso(r.deleted_at),
    odoStart: opt(r.odo_start),
    odoEnd: opt(r.odo_end),
    odoStartPhoto: opt(r.odo_start_photo),
    odoEndPhoto: opt(r.odo_end_photo),
    startedAt: iso(r.started_at),
    endedAt: iso(r.ended_at),
    routeKm: opt(r.route_km),
    source: opt(r.source) as EntrySource | undefined,
    status: opt(r.status) as EntryStatus | undefined,
    vendorId: opt(r.vendor_id),
    expenses: opt(r.expenses),
    payment: opt(r.payment),
    fixReason: opt(r.fix_reason) as FixReason | undefined,
    fixNote: opt(r.fix_note),
    fixItem: opt(r.fix_item),
    submittedAt: iso(r.submitted_at),
    reviewedAt: iso(r.reviewed_at),
  });
}

// JournalRecord → journal_entries columns (everything except id).
function toRow(e: JournalRecord) {
  return {
    entry_date: e.date,
    car_id: e.carId,
    booking_id: orNull(e.bookingId),
    customer: e.customer,
    from_place: e.from,
    to_place: e.to,
    km: e.km ?? null,
    fare: e.fare,
    fuel: e.fuel,
    driver_cut: e.driverCut,
    note: e.note,
    created_at: e.createdAt,
    updated_at: orNull(e.updatedAt),
    phone: orNull(e.phone),
    round_trip: e.roundTrip ?? null,
    pickup_time: orNull(e.time),
    driver: orNull(e.driver),
    deleted_at: orNull(e.deletedAt),
    odo_start: e.odoStart ?? null,
    odo_end: e.odoEnd ?? null,
    odo_start_photo: orNull(e.odoStartPhoto),
    odo_end_photo: orNull(e.odoEndPhoto),
    started_at: orNull(e.startedAt),
    ended_at: orNull(e.endedAt),
    route_km: e.routeKm ?? null,
    source: e.source ?? null,
    status: e.status ?? null,
    vendor_id: orNull(e.vendorId),
    expenses: json(e.expenses?.length ? e.expenses : null),
    payment: json(e.payment ?? null),
    fix_reason: e.fixReason ?? null,
    fix_note: orNull(e.fixNote),
    fix_item: orNull(e.fixItem),
    submitted_at: orNull(e.submittedAt),
    reviewed_at: orNull(e.reviewedAt),
  };
}

// Locks one live entry, applies `change` (null = not allowed or not found) and
// writes the whole record back.
async function changeEntry(id: string, change: (e: JournalRecord) => JournalRecord | null): Promise<JournalRecord | null> {
  if (!UUID.test(id)) return null;
  return tx(async (t) => {
    await ensureFleet(t);
    const [row] = await t<EntryRow[]>`select * from journal_entries where id = ${id} and deleted_at is null for no key update`;
    if (!row) return null;
    const next = change(toRecord(row));
    if (!next) return null;
    const values = toRow(next);
    const columns = Object.keys(values) as (keyof typeof values)[];
    await t`update journal_entries set ${t(values, ...columns)} where id = ${id}`;
    return next;
  });
}

const now = () => new Date().toISOString();

export async function listAllEntries(): Promise<JournalRecord[]> {
  const rows = await sql()<EntryRow[]>`select * from journal_entries where deleted_at is null order by entry_date desc, created_at desc`;
  return rows.map(toRecord);
}

export async function listEntries(): Promise<JournalRecord[]> {
  return (await listAllEntries()).filter(counts);
}

export async function getEntry(id: string): Promise<JournalRecord | undefined> {
  if (!UUID.test(id)) return undefined;
  const [row] = await sql()<EntryRow[]>`select * from journal_entries where id = ${id} and deleted_at is null`;
  return row ? toRecord(row) : undefined;
}

export async function getDeletedEntry(id: string): Promise<JournalRecord | undefined> {
  if (!UUID.test(id)) return undefined;
  const [row] = await sql()<EntryRow[]>`select * from journal_entries where id = ${id} and deleted_at is not null`;
  return row ? toRecord(row) : undefined;
}

async function insertEntry(t: Tx, record: JournalRecord): Promise<JournalRecord> {
  const [row] = await t<EntryRow[]>`insert into journal_entries ${t({ id: record.id, ...toRow(record) })} returning *`;
  return toRecord(row);
}

export async function addEntry(input: EntryInput): Promise<JournalRecord> {
  return tx(async (t) => {
    await ensureFleet(t);
    return insertEntry(t, { ...input, id: randomUUID(), createdAt: now() });
  });
}

// Keeps what the staff form doesn't send (odometer, driver-entry fields …).
export async function updateEntry(id: string, input: EntryInput): Promise<JournalRecord | null> {
  return changeEntry(id, (e) => ({ ...e, ...input, id, createdAt: e.createdAt, updatedAt: now() }));
}

// Marks the entry deleted and purges entries deleted more than an hour ago.
export async function deleteEntry(id: string): Promise<boolean> {
  return tx(async (t) => {
    await ensureFleet(t);
    await t`delete from journal_entries where deleted_at < ${new Date(Date.now() - KEEP_DELETED_MS).toISOString()}`;
    if (!UUID.test(id)) return false;
    const rows = await t`update journal_entries set deleted_at = now() where id = ${id} and deleted_at is null returning id`;
    return rows.length > 0;
  });
}

export async function restoreEntry(id: string): Promise<JournalRecord | null> {
  if (!UUID.test(id)) return null;
  return tx(async (t) => {
    await ensureFleet(t);
    const [row] = await t<EntryRow[]>`update journal_entries set deleted_at = null where id = ${id} and deleted_at is not null returning *`;
    return row ? toRecord(row) : null;
  });
}

// A driver sends a finished trip. A second send for the same booking (double tap)
// hits journal_driver_booking_key: ON CONFLICT DO NOTHING skips the insert without
// aborting the transaction, and the live driver entry for that booking is returned.
export async function addDriverEntry(input: DriverEntryInput): Promise<JournalRecord> {
  return tx(async (t) => {
    await ensureFleet(t);
    const at = now();
    const record: JournalRecord = { ...fromDriver(input), id: randomUUID(), createdAt: at, submittedAt: at, status: "submitted" };
    const rows = await t<EntryRow[]>`insert into journal_entries ${t({ id: record.id, ...toRow(record) })}
      on conflict (booking_id) where source = 'driver' and deleted_at is null and booking_id is not null do nothing
      returning *`;
    if (rows[0]) return toRecord(rows[0]);
    const [existing] = await t<EntryRow[]>`select * from journal_entries where source = 'driver' and deleted_at is null and booking_id = ${input.bookingId ?? null}`;
    if (!existing) throw new Error("Driver entry for this booking changed while it was being saved. Try again.");
    // The booking may have been reassigned after the first driver sent it: only this vendor's entry is theirs to return.
    if (existing.vendor_id !== input.vendorId) throw new Error("This trip was already sent to the office by another driver. Ask the office to check it.");
    return toRecord(existing);
  });
}

// The driver sends a fixed entry back. Only their own, and only while not approved.
export async function resubmitDriverEntry(id: string, vendorId: string, input: DriverEntryInput): Promise<JournalRecord | null> {
  return changeEntry(id, (e) => {
    if (e.vendorId !== vendorId || e.status === "approved") return null;
    const at = now();
    return { ...e, ...fromDriver({ ...input, vendorId }), status: "submitted", submittedAt: at, updatedAt: at };
  });
}

export async function listEntriesForVendor(vendorId: string): Promise<JournalRecord[]> {
  if (!UUID.test(vendorId)) return [];
  const rows = await sql()<EntryRow[]>`select * from journal_entries where deleted_at is null and vendor_id = ${vendorId} order by entry_date desc, created_at desc`;
  return rows.map(toRecord);
}

export async function approveEntry(id: string, money: { fare: number; fuel: number; driverCut: number }): Promise<JournalRecord | null> {
  return changeEntry(id, (e) => {
    if (e.source !== "driver") return null;
    const at = now();
    return { ...e, ...money, status: "approved", fixReason: undefined, fixNote: undefined, reviewedAt: at, updatedAt: at };
  });
}

export async function askToFix(id: string, reason: FixReason, note: string, item?: string): Promise<JournalRecord | null> {
  return changeEntry(id, (e) => {
    if (e.source !== "driver") return null;
    const at = now();
    return { ...e, status: "fix", fixReason: reason, fixNote: note, fixItem: item || undefined, reviewedAt: at, updatedAt: at };
  });
}

export async function unaskToFix(id: string): Promise<JournalRecord | null> {
  return changeEntry(id, (e) => {
    if (e.status !== "fix") return null;
    return { ...e, status: "submitted", fixReason: undefined, fixNote: undefined, fixItem: undefined, reviewedAt: undefined, updatedAt: now() };
  });
}

export async function unapproveEntry(id: string): Promise<JournalRecord | null> {
  return changeEntry(id, (e) => {
    if (e.status !== "approved") return null;
    return { ...e, status: "submitted", reviewedAt: undefined, updatedAt: now() };
  });
}

/* ------------------------- service checklist (4B.3) ------------------------- */

export async function getServiceItems(carId: string): Promise<string[]> {
  const [row] = await sql()<{ items: string[] }[]>`select items from vehicle_service_items where car_id = ${carId}`;
  return row ? [...row.items] : [];
}

export async function setServiceItems(carId: string, items: string[]): Promise<string[]> {
  return tx(async (t) => {
    await ensureFleet(t);
    if (items.length) {
      await t`insert into vehicle_service_items ${t({ car_id: carId, items: t.array(items) })}
        on conflict (car_id) do update set items = excluded.items`;
    } else {
      await t`delete from vehicle_service_items where car_id = ${carId}`;
    }
    return items;
  });
}
