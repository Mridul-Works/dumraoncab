import { randomUUID } from "crypto";
import { jsonFile } from "./db";
import type { Booking, BookingPatch } from "./bookingTypes";

// Booking store (data/bookings.json — gitignored).

export type { Booking, BookingStatus } from "./bookingTypes";

const db = jsonFile<Booking[]>("bookings.json", () => []);

export async function listBookings(): Promise<Booking[]> {
  const list = await db.read();
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getBooking(id: string): Promise<Booking | undefined> {
  return (await db.read()).find((b) => b.id === id);
}

export function addBooking(input: Omit<Booking, "id" | "createdAt" | "status"> & Partial<Pick<Booking, "status">>) {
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

// `edit` runs inside the write lock against the stored booking — for changes that
// depend on its current value (append to a note, check who owns a trip). Return
// false from it to abort the write. `touch: false` leaves updatedAt alone: driver
// app trip updates (a location ping every minute) must not look like an edit to
// the admin drawer's "changed on another computer" check.
export function updateBooking(id: string, patch: BookingPatch, opts: { edit?: (b: Booking) => boolean | void; touch?: boolean } = {}) {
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

// A trip the vendor's driver already took (accepted or running, not yet sent to
// the office) going to another vendor or to one of our cars: remember who had it,
// so their app says the office moved it instead of the trip just vanishing.
function noteMovedAway(b: Booking, patch: BookingPatch) {
  if (!("vendorId" in patch) || patch.vendorId === b.vendorId) return;
  if (patch.vendorId && patch.vendorId === b.movedFrom?.vendorId) {
    delete b.movedFrom; // moved back to the driver who had it
    return;
  }
  const t = b.trip;
  if (!b.vendorId || b.status === "cancelled" || !t || t.stage === "offered" || t.stage === "declined" || t.sentAt) return;
  b.movedFrom = { vendorId: b.vendorId, at: new Date().toISOString() };
}

export function deleteBooking(id: string) {
  return db.mutate((list) => {
    const i = list.findIndex((b) => b.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    return true;
  });
}
