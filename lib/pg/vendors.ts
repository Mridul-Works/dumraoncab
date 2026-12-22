import { randomUUID } from "crypto";
import { isUniqueViolation, iso, json, opt, orNull, sql, tx, type Db, type Tx } from "./client";
import { live } from "../vendorLive";
import type { Vendor, VendorCar, VendorDoc } from "../vendorTypes";

// Postgres side of lib/vendors.ts. A vendor is read as one aggregate: the
// vendors row, its person documents (vendor_docs with vendor_id), its cars
// (vehicles with kind 'vendor') and each car's documents (vendor_docs with
// vehicle_id). Cars are archived, never deleted: bookings and journal entries
// keep pointing at them.

type VendorRow = {
  id: string;
  code: string | null;
  created_at: Date | string;
  updated_at: Date | string | null;
  source: string;
  kind: string;
  status: string;
  name: string;
  mobile: string;
  alt_mobile: string | null;
  email: string | null;
  whatsapp: boolean | null;
  address: Vendor["address"] | null;
  radius_km: number | null;
  radius_any: boolean;
  places: NonNullable<Vendor["places"]>;
  upi: string | null;
  pan: string | null;
  rating: number | null;
  trips: number | null;
  earned: number | null;
  status_reason: string | null;
  status_message: string | null;
  status_at: Date | string | null;
  status_by: string | null;
  suspended_until: string | null;
  approved_at: Date | string | null;
  history: NonNullable<Vendor["history"]>;
  last_change: Vendor["lastChange"] | null;
};

type CarRow = {
  id: string;
  owner_vendor_id: string;
  position: number;
  name: string;
  number: string;
  type: string;
  fuel: string;
  seat_count: number | null;
  year: number | null;
};

type DocRow = {
  vendor_id: string | null;
  vehicle_id: string | null;
  position: number;
  kind: VendorDoc["kind"];
  status: VendorDoc["status"];
  file: string | null;
  file_name: string | null;
  size_kb: number | null;
  number: string | null;
  valid_till: string | null;
  note: string | null;
  reason: string | null;
  uploaded_at: Date | string | null;
  file_back: string | null;
  file_back_name: string | null;
  staff_note: string | null;
  asked_at: Date | string | null;
  reviewed_at: Date | string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digits = (m: string) => m.replace(/\D/g, "").slice(-10);

// Drops keys whose value is undefined, so optional fields are absent.
function keep<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function group<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

function toDoc(d: DocRow): VendorDoc {
  return keep({
    kind: d.kind,
    status: d.status,
    file: opt(d.file),
    fileName: opt(d.file_name),
    sizeKb: opt(d.size_kb),
    number: opt(d.number),
    validTill: opt(d.valid_till),
    note: opt(d.note),
    reason: opt(d.reason),
    uploadedAt: iso(d.uploaded_at),
    fileBack: opt(d.file_back),
    fileBackName: opt(d.file_back_name),
    staffNote: opt(d.staff_note),
    askedAt: iso(d.asked_at),
    reviewedAt: iso(d.reviewed_at),
  });
}

function toCar(c: CarRow, docs: DocRow[]): VendorCar {
  return {
    id: c.id,
    model: c.name,
    number: c.number,
    type: c.type,
    fuel: c.fuel,
    seats: c.seat_count ?? 0,
    year: c.year ?? 0,
    docs: docs.map(toDoc),
  };
}

// Builds the vendors with their documents and cars: four queries however many
// vendors there are. Callers apply live() where the JSON store does.
async function assemble(db: Db, rows: VendorRow[]): Promise<Vendor[]> {
  if (!rows.length) return [];
  const vendorIds = rows.map((r) => r.id);
  const personDocs = await db<DocRow[]>`select * from vendor_docs where vendor_id = any(${vendorIds}::uuid[]) order by vendor_id, position`;
  const cars = await db<CarRow[]>`select * from vehicles where kind = 'vendor' and archived_at is null and owner_vendor_id = any(${vendorIds}::uuid[]) order by owner_vendor_id, position`;
  const carIds = cars.map((c) => c.id);
  const carDocs = carIds.length
    ? await db<DocRow[]>`select * from vendor_docs where vehicle_id = any(${carIds}::text[]) order by vehicle_id, position`
    : [];

  const docsByVendor = group(personDocs, (d) => d.vendor_id ?? "");
  const carDocsByCar = group(carDocs, (d) => d.vehicle_id ?? "");
  const carsByVendor = group(cars, (c) => c.owner_vendor_id);

  return rows.map((r) => {
    const status = r.status as Vendor["status"];
    return keep<Vendor>({
      id: r.id,
      createdAt: iso(r.created_at) as string,
      updatedAt: iso(r.updated_at),
      source: r.source as Vendor["source"],
      kind: r.kind as Vendor["kind"],
      status,
      name: r.name,
      mobile: r.mobile,
      altMobile: opt(r.alt_mobile),
      email: opt(r.email),
      whatsapp: opt(r.whatsapp),
      address: opt(r.address),
      // radius_any = "any distance" (null); otherwise the radius, or absent.
      radiusKm: r.radius_any ? null : opt(r.radius_km),
      places: r.places,
      docs: (docsByVendor.get(r.id) ?? []).map(toDoc),
      cars: (carsByVendor.get(r.id) ?? []).map((c) => toCar(c, carDocsByCar.get(c.id) ?? [])),
      upi: opt(r.upi),
      pan: opt(r.pan),
      rating: opt(r.rating),
      trips: opt(r.trips),
      earned: opt(r.earned),
      statusReason: opt(r.status_reason),
      history: r.history,
      code: opt(r.code),
      statusAt: iso(r.status_at),
      statusBy: opt(r.status_by),
      statusMessage: opt(r.status_message),
      // A suspension keeps null ("until staff reactivate") as a value.
      suspendedUntil: status === "suspended" ? r.suspended_until ?? null : opt(r.suspended_until),
      approvedAt: iso(r.approved_at),
      lastChange: opt(r.last_change),
    });
  });
}

export async function listVendors(): Promise<Vendor[]> {
  const db = sql();
  const rows = await db<VendorRow[]>`select * from vendors order by created_at desc`;
  return (await assemble(db, rows)).map(live);
}

// Approved vendors only: the pool for "Assign car and driver" on a booking.
export async function listApprovedVendors(): Promise<Vendor[]> {
  return (await listVendors()).filter((v) => v.status === "approved");
}

export async function getVendor(id: string): Promise<Vendor | undefined> {
  if (!UUID.test(id)) return undefined;
  const db = sql();
  const [v] = await assemble(db, await db<VendorRow[]>`select * from vendors where id = ${id}`);
  return v && live(v);
}

export async function findVendorByMobile(mobile: string): Promise<Vendor | undefined> {
  const d = digits(mobile);
  if (d.length !== 10) return undefined;
  const db = sql();
  const [v] = await assemble(db, await db<VendorRow[]>`select * from vendors where mobile_digits = ${d} limit 1`);
  return v && live(v);
}

// Vendor row values. Radius: null = any distance (radius_any), a number = km,
// absent = neither. Absent optional fields are written as NULL.
function vendorRow(v: Vendor) {
  return {
    id: v.id,
    code: v.code ?? null,
    created_at: v.createdAt,
    updated_at: orNull(v.updatedAt),
    source: v.source,
    kind: v.kind,
    status: v.status,
    name: v.name,
    mobile: v.mobile,
    alt_mobile: v.altMobile ?? null,
    email: v.email ?? null,
    whatsapp: v.whatsapp ?? null,
    address: json(v.address),
    radius_km: typeof v.radiusKm === "number" ? v.radiusKm : null,
    radius_any: v.radiusKm === null,
    places: json(v.places ?? []),
    upi: v.upi ?? null,
    pan: v.pan ?? null,
    rating: v.rating ?? null,
    trips: v.trips ?? null,
    earned: v.earned ?? null,
    status_reason: v.statusReason ?? null,
    status_message: v.statusMessage ?? null,
    status_at: orNull(v.statusAt),
    status_by: v.statusBy ?? null,
    suspended_until: v.suspendedUntil ?? null,
    approved_at: orNull(v.approvedAt),
    history: json(v.history ?? []),
    last_change: json(v.lastChange),
  };
}

function docRows(docs: VendorDoc[], owner: { vendor_id: string } | { vehicle_id: string }) {
  return docs.map((d, position) => ({
    ...owner,
    position,
    kind: d.kind,
    status: d.status,
    file: d.file ?? null,
    file_name: d.fileName ?? null,
    size_kb: d.sizeKb ?? null,
    number: d.number ?? null,
    valid_till: orNull(d.validTill),
    note: d.note ?? null,
    reason: d.reason ?? null,
    uploaded_at: orNull(d.uploadedAt),
    file_back: d.fileBack ?? null,
    file_back_name: d.fileBackName ?? null,
    staff_note: d.staffNote ?? null,
    asked_at: orNull(d.askedAt),
    reviewed_at: orNull(d.reviewedAt),
  }));
}

function carCols(c: VendorCar, vendorId: string, position: number) {
  return {
    owner_vendor_id: vendorId,
    position,
    name: c.model,
    number: c.number,
    type: c.type,
    fuel: c.fuel,
    seat_count: c.seats,
    year: c.year,
    archived_at: null,
  };
}

// Writes the whole vendor inside the caller's transaction. Person documents are
// replaced. Each car is updated by id (or inserted), its documents are replaced,
// and cars no longer listed are archived.
async function save(t: Tx, v: Vendor, isNew: boolean): Promise<void> {
  const { id, ...cols } = vendorRow(v);
  if (isNew) await t`insert into vendors ${t({ id, ...cols })}`;
  else await t`update vendors set ${t(cols)} where id = ${id}`;

  await t`delete from vendor_docs where vendor_id = ${id}`;
  if (v.docs.length) await t`insert into vendor_docs ${t(docRows(v.docs, { vendor_id: id }))}`;

  const keptIds = v.cars.map((c) => c.id);
  if (keptIds.length) {
    await t`update vehicles set archived_at = now() where owner_vendor_id = ${id} and kind = 'vendor' and archived_at is null and not (id = any(${keptIds}::text[]))`;
  } else {
    await t`update vehicles set archived_at = now() where owner_vendor_id = ${id} and kind = 'vendor' and archived_at is null`;
  }

  for (const [position, c] of v.cars.entries()) {
    const updated = await t`update vehicles set ${t(carCols(c, id, position))} where id = ${c.id} and kind = 'vendor' and owner_vendor_id = ${id}`;
    if (updated.count === 0) {
      const inserted = await t`insert into vehicles ${t({ id: c.id, kind: "vendor", ...carCols(c, id, position) })} on conflict (id) do nothing`;
      if (inserted.count === 0) throw new Error("A car on this vendor is already used by another vendor. Reload the page and try again.");
    }
    await t`delete from vendor_docs where vehicle_id = ${c.id}`;
    if (c.docs.length) await t`insert into vendor_docs ${t(docRows(c.docs, { vehicle_id: c.id }))}`;
  }
}

export async function addVendor(input: Omit<Vendor, "id" | "createdAt">): Promise<Vendor> {
  return tx(async (t) => {
    // Serialises code numbering and the mobile check across concurrent sign-ups.
    await t`select pg_advisory_xact_lock(hashtext('vendor-code'))`;
    let code = input.code;
    if (!code) {
      // Running "VN-0001" style code: one more than the highest number used or
      // the vendor count, whichever is bigger (as the JSON store does).
      const [stats] = await t<{ last: string; total: number }[]>`select coalesce(max(nullif(regexp_replace(code, '[^0-9]', '', 'g'), '')::numeric), 0) as last, count(*)::int as total from vendors`;
      code = `VN-${String(Math.max(Number(stats.last), stats.total) + 1).padStart(4, "0")}`;
    }
    const vendor: Vendor = { ...input, code, id: randomUUID(), createdAt: new Date().toISOString() };
    try {
      await save(t, vendor, true);
    } catch (err) {
      if (isUniqueViolation(err, "vendors_mobile_digits_key")) throw new Error("A vendor with this mobile number has already signed up.");
      throw err;
    }
    return vendor;
  });
}

// `fn` edits the vendor in place; returns the updated vendor or null.
export async function updateVendor(id: string, fn: (v: Vendor) => void): Promise<Vendor | null> {
  if (!UUID.test(id)) return null;
  return tx(async (t) => {
    const rows = await t<VendorRow[]>`select * from vendors where id = ${id} for no key update`;
    const [v] = await assemble(t, rows);
    if (!v) return null;
    Object.assign(v, live(v));
    fn(v);
    v.updatedAt = new Date().toISOString();
    await save(t, v, false);
    return v;
  });
}

export async function deleteVendor(id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  return tx(async (t) => {
    const rows = await t`select id from vendors where id = ${id} for no key update`;
    if (!rows.length) return false;
    // Archive the cars first: once the vendor row is gone their owner is set to NULL,
    // and the table only allows an owner-less car when it is archived.
    await t`update vehicles set archived_at = now() where owner_vendor_id = ${id} and archived_at is null`;
    // vendor_docs and driver_prefs cascade; bookings and journal entries keep the rows, with the vendor set to NULL.
    await t`delete from vendors where id = ${id}`;
    return true;
  });
}
