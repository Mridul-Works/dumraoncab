import { randomUUID } from "crypto";
import { jsonFile, usingPostgres } from "./db";
import type { Booking, BookingPatch } from "./bookingTypes";
import { noteMovedAway } from "./bookingMoves";
import * as pg from "./pg/bookings";

// Booking store (data/bookings.json, gitignored, or Postgres when STORAGE=postgres).

export type { Booking, BookingStatus } from "./bookingTypes";

const db = jsonFile<Booking[]>("bookings.json", () => []);

export async function listBookings(): Promise<Booking[]> {
  if (usingPostgres) return pg.listBookings();
  const list = await db.read();
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Bookings assigned to the vendor or moved away from them (newest first).
export async function listBookingsForVendor(vendorId: string): Promise<Booking[]> {
  if (usingPostgres) return pg.listBookingsForVendor(vendorId);
  return (await listBookings()).filter((b) => b.vendorId === vendorId || b.movedFrom?.vendorId === vendorId);
}

export async function getBooking(id: string): Promise<Booking | undefined> {
  if (usingPostgres) return pg.getBooking(id);
  return (await db.read()).find((b) => b.id === id);
}

export function addBooking(input: Omit<Booking, "id" | "createdAt" | "status"> & Partial<Pick<Booking, "status">>) {
  if (usingPostgres) return pg.addBooking(input);
  return db.mutate((list) => {
    const booking: Booking = {
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      status: input.status ?? "new",
    };
    list.push(booking);
    return booking;
  });
}

// `edit` runs inside the write lock against the stored booking, for changes that
// depend on its current value (append to a note, check who owns a trip). Return
// false from it to abort the write. `touch: false` leaves updatedAt alone: driver
// app trip updates (a location ping every minute) must not look like an edit to
// the admin drawer's "changed on another computer" check.
export function updateBooking(id: string, patch: BookingPatch, opts: { edit?: (b: Booking) => boolean | void; touch?: boolean } = {}) {
  if (usingPostgres) return pg.updateBooking(id, patch, opts);
  return db.mutate((list) => {
    const booking = list.find((b) => b.id === id);
    if (!booking) return null;
    if (opts.edit?.(booking) === false) return null;
    noteMovedAway(booking, patch);
    for (const [key, value] of Object.entries(patch)) {
      // `undefined` clears an optional field (e.g. removing a quote).
      if (value === undefined) delete (booking as Record<string, unknown>)[key];
      else (booking as Record<string, unknown>)[key] = value;
    }
    if (opts.touch !== false) booking.updatedAt = new Date().toISOString();
    return booking;
  });
}

export function deleteBooking(id: string) {
  if (usingPostgres) return pg.deleteBooking(id);
  return db.mutate((list) => {
    const i = list.findIndex((b) => b.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    return true;
  });
}
