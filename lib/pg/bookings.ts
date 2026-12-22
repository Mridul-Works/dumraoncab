import { randomUUID } from "crypto";
import type { Booking, BookingPatch, DriverTrip } from "../bookingTypes";
import { noteMovedAway } from "../bookingMoves";
import { assertWritable, sql, tx, iso, hhmm, orNull, json, type Db, type Tx } from "./client";
import { ensureFleet } from "./fleet";

// Postgres side of lib/store.ts (bookings). A Booking is the bookings row plus the
// optional trips row (Booking.trip) and the moved_from_* columns (Booking.movedFrom).

// bookings b left join trips tp: one row per booking, trip columns NULL when there is no trip.
// Every column is named (no b.* or tp.*), so a future trips column can't shadow a bookings one.
const bookingsFrom = (db: Db) => db`select
    b.id, b.created_at, b.updated_at, b.status, b.source, b.service, b.name, b.phone, b.from_place, b.to_place,
    b.pickup_date, b.pickup_time, b.car, b.notes, b.admin_note, b.quote, b.people, b.car_id, b.vendor_id,
    b.vendor_car_id, b.driver_name, b.driver_mobile, b.cancel_reason, b.moved_from_vendor_id, b.moved_from_at,
    b.moved_from_seen,
    tp.stage, tp.decline_reason, tp.start_km, tp.meter_confirmed, tp.end_km, tp.started_at, tp.ended_at,
    tp.expenses, tp.collected, tp.payment, tp.office_note, tp.approved, tp.share, tp.offered_at, tp.answered_at,
    tp.start_photo, tp.end_photo, tp.arrived_at, tp.whatsapp_at, tp.boarded_at, tp.no_show_at, tp.paid_at,
    tp.entry_id, tp.sent_at, tp.cash_handed_over, tp.cancel_seen, tp.location_lat, tp.location_lng,
    tp.location_at, tp.location_off
  from bookings b left join trips tp on tp.booking_id = b.id`;

type BookingRow = {
  id: string;
  created_at: Date | string;
  updated_at: Date | string | null;
  status: Booking["status"];
  source: Booking["source"];
  service: string;
  name: string;
  phone: string;
  from_place: string;
  to_place: string;
  pickup_date: string | null;
  pickup_time: string | null;
  car: string;
  notes: string;
  admin_note: string | null;
  quote: number | null;
  people: number | null;
  car_id: string | null;
  vendor_id: string | null;
  vendor_car_id: string | null;
  driver_name: string | null;
  driver_mobile: string | null;
  cancel_reason: string | null;
  moved_from_vendor_id: string | null;
  moved_from_at: Date | string | null;
  moved_from_seen: boolean | null;
  // trips columns
  stage: DriverTrip["stage"] | null;
  decline_reason: string | null;
  start_km: number | null;
  meter_confirmed: boolean | null;
  end_km: number | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  expenses: DriverTrip["expenses"] | null;
  collected: number | null;
  payment: DriverTrip["payment"] | null;
  office_note: string | null;
  approved: boolean | null;
  share: number | null;
  offered_at: Date | string | null;
  answered_at: Date | string | null;
  start_photo: string | null;
  end_photo: string | null;
  arrived_at: Date | string | null;
  whatsapp_at: Date | string | null;
  boarded_at: Date | string | null;
  no_show_at: Date | string | null;
  paid_at: Date | string | null;
  entry_id: string | null;
  sent_at: Date | string | null;
  cash_handed_over: boolean | null;
  cancel_seen: boolean | null;
  location_lat: number | null;
  location_lng: number | null;
  location_at: Date | string | null;
  location_off: boolean | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Column names of an object, typed for the sql() column-list helper.
const columnsOf = <T extends object>(o: T) => Object.keys(o) as (keyof T)[];

// Drops the NULL (and undefined) keys: a NULL column is an absent optional field.
function dropNull<T>(o: Record<string, unknown>): T {
  for (const k of Object.keys(o)) if (o[k] == null) delete o[k];
  return o as T;
}

function toTrip(r: BookingRow): DriverTrip {
  return dropNull<DriverTrip>({
    stage: r.stage,
    declineReason: r.decline_reason,
    startKm: r.start_km,
    meterConfirmed: r.meter_confirmed,
    endKm: r.end_km,
    startedAt: iso(r.started_at),
    endedAt: iso(r.ended_at),
    expenses: r.expenses,
    collected: r.collected,
    payment: r.payment,
    officeNote: r.office_note,
    approved: r.approved,
    share: r.share,
    offeredAt: iso(r.offered_at),
    answeredAt: iso(r.answered_at),
    startPhoto: r.start_photo,
    endPhoto: r.end_photo,
    arrivedAt: iso(r.arrived_at),
    whatsappAt: iso(r.whatsapp_at),
    boardedAt: iso(r.boarded_at),
    noShowAt: iso(r.no_show_at),
    paidAt: iso(r.paid_at),
    entryId: r.entry_id,
    sentAt: iso(r.sent_at),
    cashHandedOver: r.cash_handed_over,
    cancelSeen: r.cancel_seen,
    location:
      r.location_lat == null || r.location_lng == null
        ? undefined
        : { lat: r.location_lat, lng: r.location_lng, at: iso(r.location_at) ?? "" },
    locationOff: r.location_off,
  });
}

function toBooking(r: BookingRow): Booking {
  return dropNull<Booking>({
    id: r.id,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: iso(r.updated_at),
    status: r.status,
    source: r.source,
    service: r.service,
    name: r.name,
    phone: r.phone,
    from: r.from_place,
    to: r.to_place,
    date: r.pickup_date ?? "",
    time: hhmm(r.pickup_time) ?? "",
    car: r.car,
    notes: r.notes,
    adminNote: r.admin_note,
    quote: r.quote,
    people: r.people,
    carId: r.car_id,
    vendorId: r.vendor_id,
    vendorCarId: r.vendor_car_id,
    driverName: r.driver_name,
    driverMobile: r.driver_mobile,
    cancelReason: r.cancel_reason,
    trip: r.stage ? toTrip(r) : undefined,
    movedFrom: r.moved_from_vendor_id
      ? {
          vendorId: r.moved_from_vendor_id,
          at: iso(r.moved_from_at) ?? "",
          ...(r.moved_from_seen != null ? { seen: r.moved_from_seen } : {}),
        }
      : undefined,
  });
}

// Every bookings column a Booking maps to, except id and created_at (set once on
// insert, never changed). "" for an id-like field means no value (orNull), so an
// empty vendorId is stored as NULL, not as an invalid uuid.
function toRow(b: Booking) {
  return {
    updated_at: orNull(b.updatedAt),
    status: b.status,
    source: b.source,
    service: b.service,
    name: b.name,
    phone: b.phone,
    from_place: b.from,
    to_place: b.to,
    pickup_date: orNull(b.date),
    pickup_time: orNull(b.time),
    car: b.car,
    notes: b.notes,
    admin_note: b.adminNote ?? null,
    quote: b.quote ?? null,
    people: b.people ?? null,
    car_id: orNull(b.carId),
    vendor_id: orNull(b.vendorId),
    vendor_car_id: orNull(b.vendorCarId),
    driver_name: b.driverName ?? null,
    driver_mobile: b.driverMobile ?? null,
    cancel_reason: b.cancelReason ?? null,
    moved_from_vendor_id: orNull(b.movedFrom?.vendorId),
    moved_from_at: orNull(b.movedFrom?.at),
    moved_from_seen: b.movedFrom?.seen ?? null,
  };
}

function toTripRow(tr: DriverTrip) {
  return {
    stage: tr.stage,
    decline_reason: tr.declineReason ?? null,
    start_km: tr.startKm ?? null,
    meter_confirmed: tr.meterConfirmed ?? null,
    end_km: tr.endKm ?? null,
    started_at: orNull(tr.startedAt),
    ended_at: orNull(tr.endedAt),
    expenses: json(tr.expenses),
    collected: tr.collected ?? null,
    payment: tr.payment ?? null,
    office_note: tr.officeNote ?? null,
    approved: tr.approved ?? null,
    share: tr.share ?? null,
    offered_at: orNull(tr.offeredAt),
    answered_at: orNull(tr.answeredAt),
    start_photo: tr.startPhoto ?? null,
    end_photo: tr.endPhoto ?? null,
    arrived_at: orNull(tr.arrivedAt),
    whatsapp_at: orNull(tr.whatsappAt),
    boarded_at: orNull(tr.boardedAt),
    no_show_at: orNull(tr.noShowAt),
    paid_at: orNull(tr.paidAt),
    entry_id: orNull(tr.entryId),
    sent_at: orNull(tr.sentAt),
    cash_handed_over: tr.cashHandedOver ?? null,
    cancel_seen: tr.cancelSeen ?? null,
    location_lat: tr.location?.lat ?? null,
    location_lng: tr.location?.lng ?? null,
    location_at: orNull(tr.location?.at),
    location_off: tr.locationOff ?? null,
  };
}

async function upsertTrip(t: Tx, bookingId: string, trip: DriverTrip) {
  const row = toTripRow(trip);
  await t`insert into trips ${t({ booking_id: bookingId, ...row })} on conflict (booking_id) do update set ${t(row, ...columnsOf(row))}`;
}

export async function listBookings(): Promise<Booking[]> {
  const db = sql();
  const rows = (await db`${bookingsFrom(db)} order by b.created_at desc`) as BookingRow[];
  return rows.map(toBooking);
}

// Bookings the vendor is assigned to, or was moved away from (newest first).
// Callers still filter by who owns the trip; this only narrows the read.
export async function listBookingsForVendor(vendorId: string): Promise<Booking[]> {
  if (!UUID.test(vendorId)) return [];
  const db = sql();
  const rows = (await db`${bookingsFrom(db)} where b.vendor_id = ${vendorId} or b.moved_from_vendor_id = ${vendorId} order by b.created_at desc`) as BookingRow[];
  return rows.map(toBooking);
}

export async function getBooking(id: string): Promise<Booking | undefined> {
  if (!UUID.test(id)) return undefined;
  const db = sql();
  const [row] = (await db`${bookingsFrom(db)} where b.id = ${id}`) as BookingRow[];
  return row ? toBooking(row) : undefined;
}

// Compares two mapped rows (plain strings, numbers, booleans, nulls and json wrappers).

export function addBooking(input: Omit<Booking, "id" | "createdAt" | "status"> & Partial<Pick<Booking, "status">>): Promise<Booking> {
  return tx(async (t) => {
    const booking: Booking = {
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      status: input.status ?? "new",
    };
    if (booking.carId) await ensureFleet(t);
    await t`insert into bookings ${t({ id: booking.id, created_at: booking.createdAt, ...toRow(booking) })}`;
    if (booking.trip) await upsertTrip(t, booking.id, booking.trip);
    return booking;
  });
}

// Same contract as the JSON version (lib/store.ts): `edit` aborts with null, the
// patch rules and touch:false work the same way. The bookings row is locked for
// the whole change, so driver-app trip writes (which also go through here) can't
// interleave with an admin edit.
export function updateBooking(
  id: string,
  patch: BookingPatch,
  opts: { edit?: (b: Booking) => boolean | void; touch?: boolean } = {},
): Promise<Booking | null> {
  if (!UUID.test(id)) return Promise.resolve(null);
  return tx(async (t) => {
    // NO KEY UPDATE: the id never changes, so FK checks from journal inserts (KEY SHARE) don't wait on this lock.
    const [row] = (await t`${bookingsFrom(t)} where b.id = ${id} for no key update of b`) as BookingRow[];
    if (!row) return null;
    const booking = toBooking(row);
    // Stored values before the edit. Only the tables whose values changed are written,
    // so a trip ping that changes nothing costs no UPDATE.
    // Serialised now: the rows hold references (json() keeps the expenses array),
    // and edits often change those arrays in place, which would hide the change.
    const before = { booking: JSON.stringify(toRow(booking)), trip: booking.trip ? JSON.stringify(toTripRow(booking.trip)) : null };
    if (opts.edit?.(booking) === false) return null;
    noteMovedAway(booking, patch);
    for (const [key, value] of Object.entries(patch)) {
      // `undefined` clears an optional field (e.g. removing a quote).
      if (value === undefined) delete (booking as Record<string, unknown>)[key];
      else (booking as Record<string, unknown>)[key] = value;
    }
    if (opts.touch !== false) booking.updatedAt = new Date().toISOString();

    const cols = toRow(booking);
    const tripCols = booking.trip ? toTripRow(booking.trip) : null;
    if (before.booking !== JSON.stringify(cols)) {
      if (booking.carId) await ensureFleet(t);
      await t`update bookings set ${t(cols, ...columnsOf(cols))} where id = ${id}`;
    }
    if (booking.trip) {
      if (before.trip !== JSON.stringify(tripCols)) await upsertTrip(t, id, booking.trip);
    } else if (before.trip) await t`delete from trips where booking_id = ${id}`;
    return booking;
  });
}

// Hard delete: trips cascade, journal entries keep their rows with booking_id NULL.
export async function deleteBooking(id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  assertWritable();
  const res = await sql()`delete from bookings where id = ${id}`;
  return res.count > 0;
}
