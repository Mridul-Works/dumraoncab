import type { Vendor } from "./vendorTypes";

// Pure helper shared by the JSON store (lib/vendors.ts) and the Postgres store
// (lib/pg/vendors.ts). No Node imports.

// Indian date "YYYY-MM-DD" (the business runs on IST).
const istToday = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

// A suspension "for 7 / 30 days" ends by itself: from its end date the vendor
// reads as approved again (the stored record is fixed up on the next write).
export function live(v: Vendor): Vendor {
  if (v.status === "suspended" && v.suspendedUntil && v.suspendedUntil <= istToday()) {
    return { ...v, status: "approved", suspendedUntil: undefined, statusReason: undefined, statusMessage: undefined };
  }
  return v;
}
