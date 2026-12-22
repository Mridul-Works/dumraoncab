import { randomUUID } from "crypto";
import { jsonFile, usingPostgres } from "./db";
import * as pg from "./pg/vendors";
import { live } from "./vendorLive";
import type { Vendor } from "./vendorTypes";

// Vendor store (data/vendors.json - gitignored, or Postgres when STORAGE=postgres).
// Shared by the admin Vendors section and the driver app.

export * from "./vendorTypes";

const db = jsonFile<Vendor[]>("vendors.json", () => []);

export async function listVendors(): Promise<Vendor[]> {
  if (usingPostgres) return pg.listVendors();
  const list = (await db.read()).map(live);
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Approved vendors only - the pool for "Assign car and driver" on a booking.
export async function listApprovedVendors(): Promise<Vendor[]> {
  if (usingPostgres) return pg.listApprovedVendors();
  return (await listVendors()).filter((v) => v.status === "approved");
}

export async function getVendor(id: string): Promise<Vendor | undefined> {
  if (usingPostgres) return pg.getVendor(id);
  const v = (await db.read()).find((x) => x.id === id);
  return v && live(v);
}

const digits = (m: string) => m.replace(/\D/g, "").slice(-10);

export async function findVendorByMobile(mobile: string): Promise<Vendor | undefined> {
  if (usingPostgres) return pg.findVendorByMobile(mobile);
  const d = digits(mobile);
  const v = d.length === 10 ? (await db.read()).find((v) => digits(v.mobile) === d) : undefined;
  return v && live(v);
}

export function addVendor(input: Omit<Vendor, "id" | "createdAt">) {
  if (usingPostgres) return pg.addVendor(input);
  return db.mutate((list) => {
    // Running "VN-0001" style code, shown on the admin "Vendor added" screen.
    const last = list.reduce((n, v) => Math.max(n, Number(v.code?.replace(/\D/g, "")) || 0), 0);
    const code = input.code || `VN-${String(Math.max(last, list.length) + 1).padStart(4, "0")}`;
    const vendor: Vendor = { ...input, code, id: randomUUID(), createdAt: new Date().toISOString() };
    list.push(vendor);
    return vendor;
  });
}

// `fn` edits the vendor in place; returns the updated vendor or null.
export function updateVendor(id: string, fn: (v: Vendor) => void) {
  if (usingPostgres) return pg.updateVendor(id, fn);
  return db.mutate((list) => {
    const v = list.find((x) => x.id === id);
    if (!v) return null;
    Object.assign(v, live(v));
    fn(v);
    v.updatedAt = new Date().toISOString();
    return v;
  });
}

export function deleteVendor(id: string) {
  if (usingPostgres) return pg.deleteVendor(id);
  return db.mutate((list) => {
    const i = list.findIndex((v) => v.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    return true;
  });
}
