import type { Booking, BookingPatch } from "./bookingTypes";

// Pure booking helper shared by the JSON store (lib/store.ts) and the Postgres
// store (lib/pg/bookings.ts). No Node or database imports.

// A trip the vendor's driver already took (accepted or running, not yet sent to
// the office) going to another vendor or to one of our cars: remember who had it,
// so their app says the office moved it instead of the trip just vanishing.
export function noteMovedAway(b: Booking, patch: BookingPatch) {
  if (!("vendorId" in patch) || patch.vendorId === b.vendorId) return;
  if (patch.vendorId && patch.vendorId === b.movedFrom?.vendorId) {
    delete b.movedFrom; // moved back to the driver who had it
    return;
  }
  const t = b.trip;
  if (!b.vendorId || b.status === "cancelled" || !t || t.stage === "offered" || t.stage === "declined" || t.sentAt) return;
  b.movedFrom = { vendorId: b.vendorId, at: new Date().toISOString() };
}
