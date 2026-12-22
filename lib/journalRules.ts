import { meterKm, type DriverEntryInput, type JournalRecord } from "./journalTypes";

// Daily Diary rules shared by the JSON store (lib/journal.ts) and the Postgres
// side (lib/pg/journal.ts), so both backends record the same entries.

// What the staff entry panel saves.
export type EntryInput = Pick<
  JournalRecord,
  "date" | "carId" | "bookingId" | "customer" | "phone" | "from" | "to" | "roundTrip" | "km" | "fare" | "fuel" | "driverCut" | "note"
> &
  // Figma 4C: pickup time, driver, tolls/parking (as expenses) and "Paid by".
  Partial<Pick<JournalRecord, "time" | "driver" | "expenses" | "payment">>;

// Deleted entries stay in the file for a while (marked deletedAt) so the
// "Entry deleted · Undo" toast can bring them back (Figma 4C.10); they're
// dropped for good on a later delete.
export const KEEP_DELETED_MS = 60 * 60 * 1000;

export function fromDriver(input: DriverEntryInput): Omit<JournalRecord, "id" | "createdAt"> {
  return {
    source: "driver",
    vendorId: input.vendorId,
    carId: input.carId,
    date: input.date,
    bookingId: input.bookingId || undefined,
    customer: input.customer ?? "",
    phone: input.phone || undefined,
    from: input.from,
    to: input.to,
    roundTrip: input.roundTrip || undefined,
    km: input.km ?? meterKm(input),
    routeKm: input.routeKm,
    odoStart: input.odoStart,
    odoEnd: input.odoEnd,
    odoStartPhoto: input.odoStartPhoto,
    odoEndPhoto: input.odoEndPhoto,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    fare: input.fare,
    fuel: input.fuel ?? 0,
    driverCut: input.driverCut ?? 0,
    expenses: input.expenses?.length ? input.expenses : undefined,
    payment: input.payment,
    note: input.note ?? "",
  };
}
