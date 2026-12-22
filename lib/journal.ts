import { randomUUID } from "crypto";
import { jsonFile, usingPostgres } from "./db";
import { counts, type DriverEntryInput, type FixReason, type JournalRecord } from "./journalTypes";
import { fromDriver, KEEP_DELETED_MS, type EntryInput } from "./journalRules";
import * as pg from "./pg/journal";

// Daily Diary store (data/journal.json): one entry per trip actually run, with
// what it earned and what it cost. Staff write entries in the admin; drivers
// send theirs from the driver app, and the office checks them (Figma 4B.5–4B.7).

export * from "./journalTypes";
export type { EntryInput } from "./journalRules";

const db = jsonFile<JournalRecord[]>("journal.json", () => []);

const live = (e: JournalRecord) => !e.deletedAt;

// Every entry, including driver entries still waiting for the office.
// Newest day first; within a day, most recently logged first.
export async function listAllEntries(): Promise<JournalRecord[]> {
  if (usingPostgres) return pg.listAllEntries();
  const list = (await db.read()).filter(live);
  return list.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
}

// The entries that count (staff entries + approved driver entries): what
// totals, the dashboard, fleet and the CSV export use.
export async function listEntries(): Promise<JournalRecord[]> {
  if (usingPostgres) return pg.listEntries();
  return (await listAllEntries()).filter(counts);
}

export async function getEntry(id: string): Promise<JournalRecord | undefined> {
  if (usingPostgres) return pg.getEntry(id);
  return (await db.read()).find((e) => e.id === id && live(e));
}

// A just-deleted entry, for the undo toast.
export async function getDeletedEntry(id: string): Promise<JournalRecord | undefined> {
  if (usingPostgres) return pg.getDeletedEntry(id);
  return (await db.read()).find((e) => e.id === id && !live(e));
}

export function addEntry(input: EntryInput) {
  if (usingPostgres) return pg.addEntry(input);
  return db.mutate((list) => {
    const entry: JournalRecord = { ...input, id: randomUUID(), createdAt: new Date().toISOString() };
    list.push(entry);
    return entry;
  });
}

// Keeps what the staff form doesn't send (odometer, driver-entry fields …).
export function updateEntry(id: string, input: EntryInput) {
  if (usingPostgres) return pg.updateEntry(id, input);
  return db.mutate((list) => {
    const i = list.findIndex((e) => e.id === id && live(e));
    if (i === -1) return null;
    list[i] = { ...list[i], ...input, id, createdAt: list[i].createdAt, updatedAt: new Date().toISOString() };
    return list[i];
  });
}

// Marks the entry deleted (it drops out of every list straight away) and
// clears out entries deleted more than an hour ago.
export function deleteEntry(id: string) {
  if (usingPostgres) return pg.deleteEntry(id);
  return db.mutate((list) => {
    const now = Date.now();
    for (let j = list.length - 1; j >= 0; j--) {
      const at = list[j].deletedAt;
      if (at && now - Date.parse(at) > KEEP_DELETED_MS) list.splice(j, 1);
    }
    const e = list.find((x) => x.id === id && live(x));
    if (!e) return false;
    e.deletedAt = new Date(now).toISOString();
    return true;
  });
}

// "Undo" on the delete toast.
export function restoreEntry(id: string) {
  if (usingPostgres) return pg.restoreEntry(id);
  return db.mutate((list) => {
    const e = list.find((x) => x.id === id && !live(x));
    if (!e) return null;
    delete e.deletedAt;
    return e;
  });
}

// Entries keep their carId when a car is deleted, so history stays intact;
// the UI shows such entries as "Removed car".

/* ------------------------- driver-submitted entries ------------------------- */

// A driver sends a finished trip from the driver app. It arrives as
// "submitted" and only counts in the Daily Diary once the office approves it.
export function addDriverEntry(input: DriverEntryInput) {
  if (usingPostgres) return pg.addDriverEntry(input);
  return db.mutate((list) => {
    const now = new Date().toISOString();
    const entry: JournalRecord = { ...fromDriver(input), id: randomUUID(), createdAt: now, submittedAt: now, status: "submitted" };
    list.push(entry);
    return entry;
  });
}

// The driver sends a fixed entry back after "Ask to fix". Only their own, and
// only while it is not approved. Returns null when not allowed.
export function resubmitDriverEntry(id: string, vendorId: string, input: DriverEntryInput) {
  if (usingPostgres) return pg.resubmitDriverEntry(id, vendorId, input);
  return db.mutate((list) => {
    const i = list.findIndex((e) => e.id === id && live(e));
    const old = list[i];
    if (!old || old.vendorId !== vendorId || old.status === "approved") return null;
    const now = new Date().toISOString();
    list[i] = { ...old, ...fromDriver({ ...input, vendorId }), status: "submitted", submittedAt: now, updatedAt: now };
    return list[i];
  });
}

// One driver's/owner's entries (all statuses), newest first, for the driver app.
export async function listEntriesForVendor(vendorId: string): Promise<JournalRecord[]> {
  if (usingPostgres) return pg.listEntriesForVendor(vendorId);
  return (await listAllEntries()).filter((e) => e.vendorId === vendorId);
}

// Office: approve, with the money as checked (Fare / Fuel / Driver share).
export function approveEntry(id: string, money: { fare: number; fuel: number; driverCut: number }) {
  if (usingPostgres) return pg.approveEntry(id, money);
  return db.mutate((list) => {
    const e = list.find((x) => x.id === id && live(x));
    if (!e || e.source !== "driver") return null;
    const now = new Date().toISOString();
    Object.assign(e, money, { status: "approved", fixReason: undefined, fixNote: undefined, reviewedAt: now, updatedAt: now });
    return e;
  });
}

// Office: send the entry back to the driver with a note. It stays on hold.
// `item` names what to fix for the toast ("toll receipt").
export function askToFix(id: string, reason: FixReason, note: string, item?: string) {
  if (usingPostgres) return pg.askToFix(id, reason, note, item);
  return db.mutate((list) => {
    const e = list.find((x) => x.id === id && live(x));
    if (!e || e.source !== "driver") return null;
    const now = new Date().toISOString();
    Object.assign(e, { status: "fix", fixReason: reason, fixNote: note, fixItem: item || undefined, reviewedAt: now, updatedAt: now });
    return e;
  });
}

// Undo "Ask to fix" (toast, Figma 4B.12): back to waiting for a check.
export function unaskToFix(id: string) {
  if (usingPostgres) return pg.unaskToFix(id);
  return db.mutate((list) => {
    const e = list.find((x) => x.id === id && live(x));
    if (!e || e.status !== "fix") return null;
    Object.assign(e, { status: "submitted", fixReason: undefined, fixNote: undefined, fixItem: undefined, reviewedAt: undefined, updatedAt: new Date().toISOString() });
    return e;
  });
}

/* ------------------------- service checklist (4B.3) ------------------------- */

// What's due at each car's next service ("Engine oil", "Oil filter" …), shown
// as chips on the one-car view (choices: SERVICE_ITEMS). Keyed by car id.
const services = jsonFile<Record<string, string[]>>("service-items.json", () => ({}));

export async function getServiceItems(carId: string): Promise<string[]> {
  if (usingPostgres) return pg.getServiceItems(carId);
  return (await services.read())[carId] ?? [];
}

export function setServiceItems(carId: string, items: string[]) {
  if (usingPostgres) return pg.setServiceItems(carId, items);
  return services.mutate((all) => {
    if (items.length) all[carId] = items;
    else delete all[carId];
    return items;
  });
}

// Undo an approval (toast "Undo"): back to waiting for a check.
export function unapproveEntry(id: string) {
  if (usingPostgres) return pg.unapproveEntry(id);
  return db.mutate((list) => {
    const e = list.find((x) => x.id === id && live(x));
    if (!e || e.status !== "approved") return null;
    e.status = "submitted";
    e.reviewedAt = undefined;
    e.updatedAt = new Date().toISOString();
    return e;
  });
}
