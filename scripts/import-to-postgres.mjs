// One-off import: moves the JSON stores into the Postgres schema in
// db/migrations/0001_init.sql. Same storage choice as lib/db.ts: Upstash Redis
// when its REST env vars are set, otherwise the data/ folder.
//
//   node scripts/import-to-postgres.mjs            dry run (default): reads every
//                                                  store, maps and checks the rows,
//                                                  prints a report, writes nothing
//   node scripts/import-to-postgres.mjs --apply    uploads files (Neon Object Storage when
//                                                  the AWS_* variables are set, else
//                                                  Vercel Blob with BLOB_READ_WRITE_TOKEN), then
//                                                  inserts every row in one transaction
//
// --apply needs DATABASE_URL_UNPOOLED (or DATABASE_URL). It refuses to run when the
// dry run found blocking problems, or when a target table already has rows: import
// into a fresh database or branch. Load env files with Node's own flag, e.g.
//   node --env-file=.env.local scripts/import-to-postgres.mjs --apply

import { promises as fs } from "fs";
import path from "path";
import { seedFleet } from "../lib/site.ts";

const APPLY = process.argv.includes("--apply");
const DATA = path.join(process.cwd(), "data");
const UPLOAD_FOLDERS = ["uploads", "vendor-docs"];
const BLOB_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf" };
const BATCH = 500;

const REDIS_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";

// Stores read from the source. driver-otp.json is skipped: codes are short-lived.
const STORES = [
  "bookings.json",
  "vendors.json",
  "fleet.json",
  "fares.json",
  "company.json",
  "journal.json",
  "service-items.json",
  "driver-app.json",
  "driver-drafts.json",
  "driver-phones.json",
  "admin-secret.json",
  "driver-secret.json",
];

// Target tables in foreign-key order.
const TABLES = [
  "vendors",
  "vehicles",
  "vendor_docs",
  "bookings",
  "journal_entries",
  "trips",
  "vehicle_service_items",
  "fare_versions",
  "company_profile",
  "driver_prefs",
  "driver_drafts",
  "driver_phones",
  "app_secrets",
];

// Columns that hold jsonb (sent with sql.json) and text[] (sent with sql.array).
const JSON_COLUMNS = {
  vendors: ["address", "places", "history", "last_change"],
  journal_entries: ["expenses", "payment"],
  trips: ["expenses"],
  fare_versions: ["data"],
  company_profile: ["data"],
  driver_prefs: ["car_photos"],
  driver_drafts: ["data"],
};
const TEXT_ARRAY_COLUMNS = { vehicle_service_items: ["items"] };
const TEXT_OID = 25;

const CAR_TYPES = ["SUV", "MUV", "Compact SUV", "Hatchback", "Utility"];
const DOC_KINDS = ["photo", "aadhaar", "licence", "pan", "rc", "insurance", "permit", "puc"];
const DOC_STATUSES = ["missing", "review", "verified", "reupload"];
const VENDOR_SOURCES = ["driver-app", "admin"];
const VENDOR_KINDS = ["owner", "driver"];
const VENDOR_STATUSES = ["pending", "approved", "suspended", "rejected"];
const BOOKING_STATUSES = ["new", "contacted", "confirmed", "completed", "cancelled"];
const BOOKING_SOURCES = ["hero-widget", "booking-form", "admin"];
const TRIP_STAGES = ["offered", "accepted", "declined", "to-pickup", "waiting", "on-trip", "ended", "paid"];
const TRIP_PAYMENTS = ["cash", "upi", "office"];
const ENTRY_SOURCES = ["staff", "driver"];
const ENTRY_STATUSES = ["submitted", "fix", "approved"];
const FIX_REASONS = ["receipt", "meter", "other"];

/* ------------------------------- validators ------------------------------- */

const present = (v) => v !== undefined && v !== null && v !== "";
const isText = (v) => typeof v === "string";
const isId = (v) => typeof v === "string" && v.length > 0 && v.length <= 200;
const isBool = (v) => typeof v === "boolean";
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isInt = (v, min = -Infinity) => Number.isInteger(v) && v >= min;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isArray = (v) => Array.isArray(v);
const isUuid = (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const isInstant = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isDate = (v) =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const isTime = (v) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isMobile10 = (v) => typeof v === "string" && /^\d{10}$/.test(v);
const oneOf = (list) => (v) => list.includes(v);

// Label for a record in the report: its id when it is a usable id, else its position.
const uuidLabel = (x) => (isUuid(x?.id) ? x.id : undefined);
const idLabel = (x) => (isId(x?.id) ? x.id : undefined);

// Collects the problems for one record. Only field names are reported, never values.
function recorder(store, id, problems) {
  const push = (level, msg) => problems.push({ level, store, id, msg });
  return {
    id,
    block: (msg) => push("blocking", msg),
    fix: (msg) => push("fixed", msg),
    warn: (msg) => push("warning", msg),
    // Missing and required blocks; a present value that fails ok() blocks. Absent optional fields pass.
    field(name, value, ok, required = false) {
      if (!present(value)) {
        if (required) push("blocking", `missing ${name}`);
        return false;
      }
      if (!ok(value)) {
        push("blocking", `invalid ${name}`);
        return false;
      }
      return true;
    },
  };
}

// Runs fn for each record. A record that cannot be read is reported as blocking; the run goes on.
function eachRecord(store, items, problems, labelOf, fn) {
  items.forEach((item, i) => {
    const r = recorder(store, labelOf(item) ?? `#${i + 1}`, problems);
    try {
      fn(item, r, i);
    } catch {
      r.block("record could not be read");
    }
  });
}

const vehicleRow = (over) => ({
  id: null,
  kind: "fleet",
  owner_vendor_id: null,
  position: 0,
  name: null,
  number: "",
  type: null,
  fuel: "",
  seats: null,
  transmission: null,
  fare_class: null,
  image: null,
  note: null,
  shown: null,
  verified: null,
  odometer_km: null,
  odometer_date: null,
  next_service_km: null,
  next_service_date: null,
  updated_by: null,
  seat_count: null,
  year: null,
  created_at: null,
  updated_at: null,
  archived_at: null,
  ...over,
});

/* --------------------------------- sources -------------------------------- */

const hostOf = (url) => {
  try {
    return new URL(url).host || "(no host)";
  } catch {
    return "(invalid URL)";
  }
};

async function redisCall(...command) {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) throw new Error(`Redis ${command[0]} failed: ${data?.error ?? res.status}`);
  return data.result;
}

function redisSource() {
  return {
    label: `Upstash Redis (host ${hostOf(REDIS_URL)})`,
    async readJson(name) {
      const raw = await redisCall("GET", `dc:json:${name}`);
      return raw == null ? undefined : JSON.parse(raw);
    },
    async listUploads() {
      const keys = new Set();
      let cursor = "0";
      do {
        const [next, batch] = await redisCall("SCAN", cursor, "MATCH", "dc:file:*", "COUNT", 500);
        cursor = next;
        for (const k of batch) keys.add(k);
      } while (cursor !== "0");
      const out = [];
      for (const key of keys) {
        const rest = key.slice("dc:file:".length);
        const cut = rest.indexOf(":");
        if (cut < 0) continue;
        const folder = rest.slice(0, cut);
        const name = rest.slice(cut + 1);
        if (!UPLOAD_FOLDERS.includes(folder) || !name) continue;
        // Size from the base64 length, so the dry run does not download the files.
        const len = await redisCall("STRLEN", key);
        out.push({
          folder,
          name,
          size: Math.floor((len * 3) / 4),
          read: async () => Buffer.from(await redisCall("GET", key), "base64"),
        });
      }
      return out;
    },
  };
}

function localSource() {
  return {
    label: "data/ folder (no Redis env vars set)",
    async readJson(name) {
      let text;
      try {
        text = await fs.readFile(path.join(DATA, name), "utf8");
      } catch (err) {
        if (err.code === "ENOENT") return undefined;
        throw err;
      }
      return JSON.parse(text);
    },
    async listUploads() {
      const out = [];
      for (const folder of UPLOAD_FOLDERS) {
        const dir = path.join(DATA, folder);
        let entries = [];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        for (const e of entries) {
          if (!e.isFile()) continue;
          const file = path.join(dir, e.name);
          const { size } = await fs.stat(file);
          out.push({ folder, name: e.name, size, read: () => fs.readFile(file) });
        }
      }
      return out;
    },
  };
}

// Every store as { value } when present, { missing: true } when never saved, { corrupt: true } when not JSON.
async function readStores(source) {
  const stores = {};
  for (const name of STORES) {
    try {
      const value = await source.readJson(name);
      stores[name] = value == null ? { missing: true } : { value };
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      stores[name] = { corrupt: true };
    }
  }
  return stores;
}

/* ---------------------------------- plan ---------------------------------- */

function buildPlan(stores, uploads) {
  const problems = [];
  const rows = Object.fromEntries(TABLES.map((t) => [t, []]));
  const nowIso = new Date().toISOString();
  const uploadSet = new Set(uploads.map((u) => `${u.folder}/${u.name}`));
  const storeBlock = (store, msg) => problems.push({ level: "blocking", store, id: "-", msg });

  for (const name of STORES) if (stores[name].corrupt) storeBlock(name, "file is not valid JSON");

  const listOf = (name) => {
    const s = stores[name];
    if (s.missing || s.corrupt) return [];
    if (!isArray(s.value)) {
      storeBlock(name, "not a list");
      return [];
    }
    return s.value;
  };
  const mapOf = (name) => {
    const s = stores[name];
    if (s.missing || s.corrupt) return {};
    if (!isObject(s.value)) {
      storeBlock(name, "not an object");
      return {};
    }
    return s.value;
  };
  const valueOf = (name) => stores[name].value ?? null;

  /* vehicles: fleet cars, then vendor cars */

  const vehicleIds = new Set();
  const addVehicle = (row) => {
    rows.vehicles.push(row);
    vehicleIds.add(row.id);
  };
  // A car id that matches no car gets an archived placeholder, so the link survives.
  const carRef = (carId, r, field) => {
    if (vehicleIds.has(carId)) return carId;
    r.fix(`${field} points at no car: archived placeholder car created`);
    addVehicle(vehicleRow({ id: carId, name: "Removed car", type: "SUV", archived_at: nowIso }));
    return carId;
  };

  const fleetFromFile = !stores["fleet.json"].missing;
  const fleetStore = fleetFromFile ? "fleet.json" : "seedFleet";
  const fleetCars = fleetFromFile ? listOf("fleet.json") : seedFleet.map((c) => ({ ...c, number: "", shown: true }));
  eachRecord(fleetStore, fleetCars, problems, idLabel, (c, r, i) => {
    if (!r.field("id", c.id, isId, true)) return;
    if (vehicleIds.has(c.id)) return r.block("duplicate car id");
    r.field("name", c.name, isText, true);
    r.field("type", c.type, oneOf(CAR_TYPES), true);
    for (const f of ["number", "fuel", "seats", "transmission", "image", "note", "fareClass", "updatedBy"]) {
      r.field(f, c[f], isText);
    }
    r.field("shown", c.shown, isBool);
    r.field("verified", c.verified, isBool);
    r.field("odometerKm", c.odometerKm, (n) => isInt(n, 0));
    r.field("odometerDate", c.odometerDate, isDate);
    r.field("nextServiceKm", c.nextServiceKm, (n) => isInt(n, 0));
    r.field("nextServiceDate", c.nextServiceDate, isDate);
    r.field("createdAt", c.createdAt, isInstant);
    r.field("updatedAt", c.updatedAt, isInstant);
    addVehicle(
      vehicleRow({
        id: c.id,
        kind: "fleet",
        position: i,
        name: c.name ?? null,
        number: c.number ?? "",
        type: c.type ?? null,
        fuel: c.fuel ?? "",
        seats: c.seats ?? null,
        transmission: c.transmission ?? null,
        fare_class: c.fareClass || null,
        image: c.image || null,
        note: c.note ?? null,
        shown: c.shown ?? null,
        verified: c.verified ?? null,
        odometer_km: c.odometerKm ?? null,
        odometer_date: c.odometerDate ?? null,
        next_service_km: c.nextServiceKm ?? null,
        next_service_date: c.nextServiceDate ?? null,
        updated_by: c.updatedBy ?? null,
        created_at: c.createdAt ?? null,
        updated_at: c.updatedAt ?? null,
      }),
    );
  });

  /* vendors, their documents and vendor cars */

  const vendors = listOf("vendors.json");
  const vendorById = new Map();
  const vendorByDigits = new Map();
  const vendorCodes = new Set();
  const docKeys = new Set();

  // Documents of one owner (a vendor, or one of their cars). Each kind at most once per owner.
  const addDocs = (store, ownerId, docs, personal) => {
    if (!isArray(docs)) return recorder(store, ownerId, problems).block("docs is not a list");
    eachRecord(store, docs, problems, () => ownerId, (d, r, i) => {
      if (!r.field("kind", d.kind, oneOf(DOC_KINDS), true)) return;
      const key = `${personal ? "v" : "c"}:${ownerId}:${d.kind}`;
      if (docKeys.has(key)) return r.block(`two ${d.kind} documents for one ${personal ? "vendor" : "car"}`);
      docKeys.add(key);
      r.field("status", d.status, oneOf(DOC_STATUSES), true);
      for (const f of ["file", "fileName", "fileBack", "fileBackName", "number", "note", "reason", "staffNote"]) {
        r.field(f, d[f], isText);
      }
      r.field("sizeKb", d.sizeKb, (n) => isInt(n, 0));
      r.field("validTill", d.validTill, isDate);
      for (const f of ["uploadedAt", "askedAt", "reviewedAt"]) r.field(f, d[f], isInstant);
      if (isText(d.file) && !uploadSet.has(`vendor-docs/${d.file}`)) r.warn("document file not found in the uploads");
      rows.vendor_docs.push({
        vendor_id: personal ? ownerId : null,
        vehicle_id: personal ? null : ownerId,
        position: i,
        kind: d.kind,
        status: d.status ?? null,
        file: d.file ?? null,
        file_name: d.fileName ?? null,
        size_kb: d.sizeKb ?? null,
        number: d.number ?? null,
        valid_till: d.validTill ?? null,
        note: d.note ?? null,
        reason: d.reason ?? null,
        uploaded_at: d.uploadedAt ?? null,
        file_back: d.fileBack ?? null,
        file_back_name: d.fileBackName ?? null,
        staff_note: d.staffNote ?? null,
        asked_at: d.askedAt ?? null,
        reviewed_at: d.reviewedAt ?? null,
      });
    });
  };

  eachRecord("vendors.json", vendors, problems, uuidLabel, (v, r) => {
    if (!r.field("id", v.id, isUuid, true)) return;
    if (vendorById.has(v.id)) return r.block("duplicate id");
    vendorById.set(v.id, v);
    r.field("createdAt", v.createdAt, isInstant, true);
    r.field("updatedAt", v.updatedAt, isInstant);
    r.field("source", v.source, oneOf(VENDOR_SOURCES), true);
    r.field("kind", v.kind, oneOf(VENDOR_KINDS), true);
    r.field("status", v.status, oneOf(VENDOR_STATUSES), true);
    r.field("name", v.name, isText, true);
    r.field("mobile", v.mobile, isText, true);
    const digits = isText(v.mobile) ? v.mobile.replace(/\D/g, "").slice(-10) : "";
    if (digits.length !== 10) r.block("mobile does not have 10 digits");
    else if (vendorByDigits.has(digits)) r.block(`same mobile as vendor ${vendorByDigits.get(digits)}`);
    else vendorByDigits.set(digits, r.id);
    r.field("code", v.code, isText);
    if (present(v.code)) {
      if (vendorCodes.has(v.code)) r.block("duplicate code");
      vendorCodes.add(v.code);
    }
    for (const f of ["altMobile", "email", "upi", "pan", "statusReason", "statusMessage", "statusBy"]) r.field(f, v[f], isText);
    r.field("whatsapp", v.whatsapp, isBool);
    r.field("address", v.address, isObject);
    r.field("places", v.places, isArray);
    r.field("history", v.history, isArray);
    r.field("lastChange", v.lastChange, isObject);
    r.field("rating", v.rating, isNum);
    r.field("trips", v.trips, (n) => isInt(n));
    r.field("earned", v.earned, (n) => isInt(n));
    r.field("statusAt", v.statusAt, isInstant);
    r.field("approvedAt", v.approvedAt, isInstant);
    r.field("suspendedUntil", v.suspendedUntil, isDate);
    // radiusKm: null = any distance; a number = km; absent = never chosen.
    let radiusKm = null;
    let radiusAny = false;
    if (v.radiusKm === null) radiusAny = true;
    else if (v.radiusKm !== undefined) {
      if (r.field("radiusKm", v.radiusKm, (n) => isInt(n, 1) && n <= 32767, true)) radiusKm = v.radiusKm;
    }

    rows.vendors.push({
      id: v.id,
      code: v.code || null,
      created_at: v.createdAt ?? null,
      updated_at: v.updatedAt ?? null,
      source: v.source ?? null,
      kind: v.kind ?? null,
      status: v.status ?? null,
      name: v.name ?? null,
      mobile: v.mobile ?? null,
      alt_mobile: v.altMobile ?? null,
      email: v.email ?? null,
      whatsapp: v.whatsapp ?? null,
      address: v.address ?? null,
      radius_km: radiusKm,
      radius_any: radiusAny,
      places: v.places ?? [],
      upi: v.upi ?? null,
      pan: v.pan ?? null,
      rating: v.rating ?? null,
      trips: v.trips ?? null,
      earned: v.earned ?? null,
      status_reason: v.statusReason ?? null,
      status_message: v.statusMessage ?? null,
      status_at: v.statusAt ?? null,
      status_by: v.statusBy ?? null,
      suspended_until: v.suspendedUntil ?? null,
      approved_at: v.approvedAt ?? null,
      history: v.history ?? [],
      last_change: v.lastChange ?? null,
    });

    addDocs("vendors.json", v.id, v.docs ?? [], true);

    const cars = v.cars ?? [];
    if (!isArray(cars)) return r.block("cars is not a list");
    eachRecord("vendors.json", cars, problems, idLabel, (c, cr, i) => {
      if (!cr.field("id", c.id, isId, true)) return;
      if (vehicleIds.has(c.id)) return cr.block("duplicate car id");
      cr.field("model", c.model, isText, true);
      cr.field("type", c.type, isText, true);
      for (const f of ["number", "fuel"]) cr.field(f, c[f], isText);
      cr.field("seats", c.seats, (n) => isInt(n, 0));
      cr.field("year", c.year, (n) => isInt(n));
      addVehicle(
        vehicleRow({
          id: c.id,
          kind: "vendor",
          owner_vendor_id: v.id,
          position: i,
          name: c.model ?? null,
          number: c.number ?? "",
          type: c.type ?? null,
          fuel: c.fuel ?? "",
          seat_count: c.seats ?? null,
          year: c.year ?? null,
        }),
      );
      addDocs("vendors.json", c.id, c.docs ?? [], false);
    });
  });

  /* daily diary (journal.json) */

  const bookingsList = listOf("bookings.json");
  const bookingIds = new Set(bookingsList.filter((b) => isUuid(b?.id)).map((b) => b.id));
  const journalIds = new Set();
  const liveDriverByBooking = new Set();

  eachRecord("journal.json", listOf("journal.json"), problems, uuidLabel, (e, r) => {
    if (!r.field("id", e.id, isUuid, true)) return;
    if (journalIds.has(e.id)) return r.block("duplicate id");
    journalIds.add(e.id);
    r.field("date", e.date, isDate, true);
    r.field("createdAt", e.createdAt, isInstant, true);
    r.field("updatedAt", e.updatedAt, isInstant);
    r.field("deletedAt", e.deletedAt, isInstant);
    r.field("startedAt", e.startedAt, isInstant);
    r.field("endedAt", e.endedAt, isInstant);
    r.field("submittedAt", e.submittedAt, isInstant);
    r.field("reviewedAt", e.reviewedAt, isInstant);
    r.field("time", e.time, isTime);
    for (const f of ["customer", "from", "to", "note", "phone", "driver", "odoStartPhoto", "odoEndPhoto", "fixNote", "fixItem"]) {
      r.field(f, e[f], isText);
    }
    r.field("roundTrip", e.roundTrip, isBool);
    r.field("km", e.km, (n) => isInt(n, 0));
    for (const f of ["fare", "fuel", "driverCut"]) r.field(f, e[f], (n) => isInt(n, 0), true);
    for (const f of ["odoStart", "odoEnd", "routeKm"]) r.field(f, e[f], (n) => isInt(n));
    r.field("source", e.source, oneOf(ENTRY_SOURCES));
    r.field("status", e.status, oneOf(ENTRY_STATUSES));
    r.field("fixReason", e.fixReason, oneOf(FIX_REASONS));
    r.field("expenses", e.expenses, isArray);
    r.field("payment", e.payment, isObject);

    const carOk = r.field("carId", e.carId, isId, true);
    const carId = carOk ? carRef(e.carId, r, "carId") : null;

    let bookingId = null;
    if (present(e.bookingId)) {
      if (!r.field("bookingId", e.bookingId, isText)) return;
      if (bookingIds.has(e.bookingId)) bookingId = e.bookingId;
      else r.fix("bookingId points at no booking: link cleared");
    }
    let vendorId = null;
    if (present(e.vendorId)) {
      if (!r.field("vendorId", e.vendorId, isText)) return;
      if (vendorById.has(e.vendorId)) vendorId = e.vendorId;
      else r.fix("vendorId points at no vendor: link cleared");
    }

    if (e.source === "driver" && !e.deletedAt && bookingId) {
      if (liveDriverByBooking.has(bookingId)) r.block("second live driver entry for one booking");
      liveDriverByBooking.add(bookingId);
    }

    rows.journal_entries.push({
      id: e.id,
      entry_date: e.date ?? null,
      car_id: carId,
      booking_id: bookingId,
      customer: e.customer ?? "",
      from_place: e.from ?? "",
      to_place: e.to ?? "",
      km: e.km ?? null,
      fare: e.fare ?? null,
      fuel: e.fuel ?? null,
      driver_cut: e.driverCut ?? null,
      note: e.note ?? "",
      created_at: e.createdAt ?? null,
      updated_at: e.updatedAt ?? null,
      phone: e.phone ?? null,
      round_trip: e.roundTrip ?? null,
      pickup_time: present(e.time) ? e.time : null,
      driver: e.driver ?? null,
      deleted_at: e.deletedAt ?? null,
      odo_start: e.odoStart ?? null,
      odo_end: e.odoEnd ?? null,
      odo_start_photo: e.odoStartPhoto ?? null,
      odo_end_photo: e.odoEndPhoto ?? null,
      started_at: e.startedAt ?? null,
      ended_at: e.endedAt ?? null,
      route_km: e.routeKm ?? null,
      source: e.source ?? null,
      status: e.status ?? null,
      vendor_id: vendorId,
      expenses: e.expenses ?? null,
      payment: e.payment ?? null,
      fix_reason: e.fixReason ?? null,
      fix_note: e.fixNote ?? null,
      fix_item: e.fixItem ?? null,
      submitted_at: e.submittedAt ?? null,
      reviewed_at: e.reviewedAt ?? null,
    });
  });

  /* bookings, and the driver trip inside each booking */

  // A trip row for one booking (Booking.trip). Returns null when the trip is not usable.
  const tripRow = (t, bookingId, r) => {
    if (!isObject(t)) {
      r.block("trip is not an object");
      return null;
    }
    r.field("trip.stage", t.stage, oneOf(TRIP_STAGES), true);
    r.field("trip.payment", t.payment, oneOf(TRIP_PAYMENTS));
    for (const f of ["declineReason", "officeNote", "startPhoto", "endPhoto"]) r.field(`trip.${f}`, t[f], isText);
    for (const f of ["startKm", "endKm"]) r.field(`trip.${f}`, t[f], (n) => isInt(n));
    for (const f of ["collected", "share"]) r.field(`trip.${f}`, t[f], (n) => isInt(n, 0));
    for (const f of ["meterConfirmed", "approved", "cashHandedOver", "cancelSeen", "locationOff"]) {
      r.field(`trip.${f}`, t[f], isBool);
    }
    for (const f of [
      "startedAt",
      "endedAt",
      "offeredAt",
      "answeredAt",
      "arrivedAt",
      "whatsappAt",
      "boardedAt",
      "noShowAt",
      "paidAt",
      "sentAt",
    ]) {
      r.field(`trip.${f}`, t[f], isInstant);
    }
    r.field("trip.expenses", t.expenses, isArray);
    const loc = t.location;
    if (loc !== undefined) {
      if (r.field("trip.location", loc, isObject, true)) {
        r.field("trip.location.lat", loc.lat, isNum, true);
        r.field("trip.location.lng", loc.lng, isNum, true);
        r.field("trip.location.at", loc.at, isInstant, true);
      }
    }
    let entryId = null;
    if (present(t.entryId)) {
      if (!r.field("trip.entryId", t.entryId, isText)) return null;
      if (journalIds.has(t.entryId)) entryId = t.entryId;
      else r.fix("trip entry is not in the diary: link cleared");
    }
    const ok = isObject(loc);
    return {
      booking_id: bookingId,
      stage: t.stage ?? null,
      decline_reason: t.declineReason ?? null,
      start_km: t.startKm ?? null,
      meter_confirmed: t.meterConfirmed ?? null,
      end_km: t.endKm ?? null,
      started_at: t.startedAt ?? null,
      ended_at: t.endedAt ?? null,
      expenses: t.expenses ?? null,
      collected: t.collected ?? null,
      payment: t.payment ?? null,
      office_note: t.officeNote ?? null,
      approved: t.approved ?? null,
      share: t.share ?? null,
      offered_at: t.offeredAt ?? null,
      answered_at: t.answeredAt ?? null,
      start_photo: t.startPhoto ?? null,
      end_photo: t.endPhoto ?? null,
      arrived_at: t.arrivedAt ?? null,
      whatsapp_at: t.whatsappAt ?? null,
      boarded_at: t.boardedAt ?? null,
      no_show_at: t.noShowAt ?? null,
      paid_at: t.paidAt ?? null,
      entry_id: entryId,
      sent_at: t.sentAt ?? null,
      cash_handed_over: t.cashHandedOver ?? null,
      cancel_seen: t.cancelSeen ?? null,
      location_lat: ok ? (loc.lat ?? null) : null,
      location_lng: ok ? (loc.lng ?? null) : null,
      location_at: ok ? (loc.at ?? null) : null,
      location_off: t.locationOff ?? null,
    };
  };

  const seenBookings = new Set();
  eachRecord("bookings.json", bookingsList, problems, uuidLabel, (b, r) => {
    if (!r.field("id", b.id, isUuid, true)) return;
    if (seenBookings.has(b.id)) return r.block("duplicate id");
    seenBookings.add(b.id);
    r.field("createdAt", b.createdAt, isInstant, true);
    r.field("updatedAt", b.updatedAt, isInstant);
    r.field("status", b.status, oneOf(BOOKING_STATUSES), true);
    r.field("source", b.source, oneOf(BOOKING_SOURCES), true);
    for (const f of ["service", "name", "phone", "from", "to", "car", "notes", "adminNote", "driverName", "driverMobile", "cancelReason"]) {
      r.field(f, b[f], isText);
    }
    r.field("date", b.date, isDate);
    r.field("time", b.time, isTime);
    r.field("quote", b.quote, (n) => isInt(n, 0));
    r.field("people", b.people, (n) => isInt(n, 0));

    let carId = null;
    if (present(b.carId)) {
      if (r.field("carId", b.carId, isId)) carId = carRef(b.carId, r, "carId");
    }
    let vendorCarId = null;
    if (present(b.vendorCarId)) {
      if (r.field("vendorCarId", b.vendorCarId, isId)) vendorCarId = carRef(b.vendorCarId, r, "vendorCarId");
    }
    let vendorId = null;
    if (present(b.vendorId)) {
      if (!r.field("vendorId", b.vendorId, isText)) return;
      if (vendorById.has(b.vendorId)) vendorId = b.vendorId;
      else r.fix("vendorId points at no vendor: link cleared");
    }

    // Booking.movedFrom: the vendor who had the trip before the office moved it.
    let movedVendor = null;
    const mf = b.movedFrom;
    if (mf !== undefined && r.field("movedFrom", mf, isObject, true)) {
      r.field("movedFrom.vendorId", mf.vendorId, isText, true);
      r.field("movedFrom.at", mf.at, isInstant, true);
      r.field("movedFrom.seen", mf.seen, isBool);
      if (isText(mf.vendorId)) {
        if (vendorById.has(mf.vendorId)) movedVendor = mf.vendorId;
        else r.fix("movedFrom vendor points at no vendor: link cleared");
      }
    }

    rows.bookings.push({
      id: b.id,
      created_at: b.createdAt ?? null,
      updated_at: b.updatedAt ?? null,
      status: b.status ?? null,
      source: b.source ?? null,
      service: b.service ?? "",
      name: b.name ?? "",
      phone: b.phone ?? "",
      from_place: b.from ?? "",
      to_place: b.to ?? "",
      pickup_date: present(b.date) ? b.date : null,
      pickup_time: present(b.time) ? b.time : null,
      car: b.car ?? "",
      notes: b.notes ?? "",
      admin_note: b.adminNote ?? null,
      quote: b.quote ?? null,
      people: b.people ?? null,
      car_id: carId,
      vendor_id: vendorId,
      vendor_car_id: vendorCarId,
      driver_name: b.driverName ?? null,
      driver_mobile: b.driverMobile ?? null,
      cancel_reason: b.cancelReason ?? null,
      moved_from_vendor_id: movedVendor,
      moved_from_at: mf?.at ?? null,
      moved_from_seen: mf?.seen ?? null,
    });

    if (b.trip !== undefined) {
      const trip = tripRow(b.trip, b.id, r);
      if (trip) rows.trips.push(trip);
    }
  });

  /* service checklist, fares, company, driver app, secrets */

  for (const [carId, items] of Object.entries(mapOf("service-items.json"))) {
    const r = recorder("service-items.json", isId(carId) ? carId : "#", problems);
    if (!vehicleIds.has(carId)) {
      r.fix("checklist for a car that no longer exists: skipped");
      continue;
    }
    if (!isArray(items) || items.some((x) => !isText(x))) {
      r.block("items is not a list of text");
      continue;
    }
    rows.vehicle_service_items.push({ car_id: carId, items });
  }

  const fares = valueOf("fares.json");
  if (fares !== null) {
    if (isObject(fares)) rows.fare_versions.push({ data: fares });
    else storeBlock("fares.json", "not an object");
  }

  const company = valueOf("company.json");
  if (company !== null) {
    if (!isObject(company)) storeBlock("company.json", "not an object");
    else {
      rows.company_profile.push({
        id: true,
        data: company,
        updated_at: isInstant(company.updatedAt) ? company.updatedAt : nowIso,
      });
    }
  }

  eachRecord("driver-app.json", Object.entries(mapOf("driver-app.json")), problems, ([k]) => (isUuid(k) ? k : undefined), (entry, r) => {
    const [vendorId, p] = entry;
    if (!vendorById.has(vendorId)) {
      r.fix("vendor not found: settings skipped");
      return;
    }
    if (!r.field("settings", p, isObject, true)) return;
    r.field("available", p.available, isBool);
    r.field("seenApproved", p.seenApproved, isBool);
    r.field("settingsDone", p.settingsDone, isBool);
    r.field("carPhotos", p.carPhotos, isObject);
    rows.driver_prefs.push({
      vendor_id: vendorId,
      available: p.available ?? null,
      seen_approved: p.seenApproved ?? null,
      settings_done: p.settingsDone ?? null,
      car_photos: p.carPhotos ?? null,
    });
  });

  // Keyed by the sign-up mobile. Keys are not printed: they are personal data.
  eachRecord("driver-drafts.json", Object.entries(mapOf("driver-drafts.json")), problems, () => undefined, (entry, r) => {
    const [mobile, draft] = entry;
    if (!r.field("mobile", mobile, isMobile10, true)) return;
    if (!r.field("draft", draft, isObject, true)) return;
    r.field("updatedAt", draft.updatedAt, isInstant);
    rows.driver_drafts.push({
      mobile,
      data: draft,
      updated_at: isInstant(draft.updatedAt) ? draft.updatedAt : nowIso,
    });
  });

  eachRecord("driver-phones.json", Object.entries(mapOf("driver-phones.json")), problems, () => undefined, (entry, r) => {
    const [mobile, rec] = entry;
    if (!r.field("mobile", mobile, isMobile10, true)) return;
    if (!r.field("phone record", rec, isObject, true)) return;
    r.field("id", rec.id, isId, true);
    if (!r.field("at", rec.at, isNum, true)) return;
    if (Number.isNaN(new Date(rec.at).getTime())) return r.block("invalid at");
    rows.driver_phones.push({ mobile, phone_id: rec.id, claimed_at: new Date(rec.at).toISOString() });
  });

  for (const [file, name] of [
    ["admin-secret.json", "admin-secret"],
    ["driver-secret.json", "driver-secret"],
  ]) {
    const secret = valueOf(file);
    if (secret === null) continue;
    const r = recorder(file, "-", problems);
    if (!isObject(secret)) r.block("not an object");
    else if (secret.key === undefined) continue; // no key generated yet
    else if (!isId(secret.key)) r.block("key is not text");
    else rows.app_secrets.push({ name, key: secret.key });
  }

  return { problems, rows, uploads };
}

/* --------------------------------- report --------------------------------- */

function printReport(plan, stores, sourceLabel, targetLabel) {
  const { problems, rows, uploads } = plan;
  const line = (s = "") => console.log(s);

  line(`Source: ${sourceLabel}`);
  line(`Target: ${targetLabel}`);
  line();
  line("Stores:");
  for (const name of STORES) {
    const s = stores[name];
    const what = s.missing
      ? "missing (nothing saved yet, skipped)"
      : s.corrupt
        ? "NOT VALID JSON"
        : isArray(s.value)
          ? `${s.value.length} records`
          : "saved";
    line(`  ${name.padEnd(20)} ${what}`);
  }
  line();
  line("Rows per table:");
  for (const t of TABLES) line(`  ${t.padEnd(24)} ${rows[t].length}`);
  line();

  const folders = Object.fromEntries(UPLOAD_FOLDERS.map((f) => [f, 0]));
  let bytes = 0;
  for (const u of uploads) {
    folders[u.folder] += 1;
    bytes += u.size;
  }
  const mb = (bytes / 1024 / 1024).toFixed(2);
  line(`Uploads: ${uploads.length} files, ${mb} MB (${UPLOAD_FOLDERS.map((f) => `${f} ${folders[f]}`).join(", ")})`);
  line();

  const blocking = problems.filter((p) => p.level === "blocking");
  const fixed = problems.filter((p) => p.level === "fixed");
  const warnings = problems.filter((p) => p.level === "warning");
  const show = (title, list) => {
    line(`${title} (${list.length}):`);
    for (const p of list) line(`  [${p.store}] ${p.id}: ${p.msg}`);
  };
  show("Blocking problems", blocking);
  show("Fixed on import", fixed);
  show("Warnings", warnings);
  line();

  if (blocking.length === 0) {
    line("Would --apply be allowed: YES (the target tables must still be empty; --apply checks that)");
  } else {
    line(`Would --apply be allowed: NO (${blocking.length} blocking problem${blocking.length === 1 ? "" : "s"})`);
  }
}

/* ---------------------------------- apply --------------------------------- */

const encodeRow = (tx, table, row) => {
  const jsonCols = JSON_COLUMNS[table] ?? [];
  const arrayCols = TEXT_ARRAY_COLUMNS[table] ?? [];
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined || v === null) out[k] = null;
    else if (jsonCols.includes(k)) out[k] = tx.json(v);
    else if (arrayCols.includes(k)) out[k] = tx.array(v, TEXT_OID);
    else out[k] = v;
  }
  return out;
};

const CONTENT_TYPES = (name) => BLOB_TYPES[name.split(".").pop().toLowerCase()] ?? "application/octet-stream";

async function applyPlan(plan, dbUrl) {
  const { default: postgres } = await import("postgres");
  const sql = postgres(dbUrl, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => {} });
  try {
    const missing = [];
    const filled = [];
    for (const t of TABLES) {
      const [{ ok }] = await sql`select to_regclass(${t}) is not null as ok`;
      if (!ok) {
        missing.push(t);
        continue;
      }
      const [{ has }] = await sql`select exists (select 1 from ${sql(t)}) as has`;
      if (has) filled.push(t);
    }
    if (missing.length) throw new Error(`tables missing, run scripts/db-migrate.mjs --apply first: ${missing.join(", ")}`);
    if (filled.length) throw new Error(`target tables already have rows: ${filled.join(", ")}. Import into a fresh database or branch.`);

    // Files first: the rows point at these names. Neon Object Storage when its
    // AWS_* variables are set (same choice as lib/db.ts), else Vercel Blob.
    if (process.env.AWS_ENDPOINT_URL_S3 && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
      const { S3Client, PutObjectCommand, HeadBucketCommand, CreateBucketCommand } = await import("@aws-sdk/client-s3");
      const s3 = new S3Client({ forcePathStyle: true });
      const Bucket = process.env.FILES_BUCKET || "dumraoncab-files";
      try {
        await s3.send(new HeadBucketCommand({ Bucket }));
      } catch {
        await s3.send(new CreateBucketCommand({ Bucket })); // private by default
        console.log(`Created private bucket ${Bucket}.`);
      }
      let done = 0;
      for (const u of plan.uploads) {
        const bytes = await u.read();
        await s3.send(new PutObjectCommand({ Bucket, Key: `${u.folder}/${u.name}`, Body: bytes, ContentType: CONTENT_TYPES(u.name) }));
        done += 1;
        if (done % 25 === 0) console.log(`  uploaded ${done}/${plan.uploads.length}`);
      }
      console.log(`Uploaded ${plan.uploads.length} files to Neon Object Storage (bucket ${Bucket}).`);
    } else if (process.env.BLOB_READ_WRITE_TOKEN) {
      const { put } = await import("@vercel/blob");
      let done = 0;
      for (const u of plan.uploads) {
        const bytes = await u.read();
        await put(`${u.folder}/${u.name}`, bytes, {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: CONTENT_TYPES(u.name),
        });
        done += 1;
        if (done % 25 === 0) console.log(`  uploaded ${done}/${plan.uploads.length}`);
      }
      console.log(`Uploaded ${plan.uploads.length} files to Vercel Blob.`);
    } else {
      console.log(`No file storage set (Neon AWS_* variables or BLOB_READ_WRITE_TOKEN): ${plan.uploads.length} files were not uploaded and stay where they are.`);
    }

    await sql.begin(async (tx) => {
      for (const t of TABLES) {
        const list = plan.rows[t];
        if (!list.length) continue;
        const cols = Object.keys(list[0]);
        for (let i = 0; i < list.length; i += BATCH) {
          const chunk = list.slice(i, i + BATCH).map((row) => encodeRow(tx, t, row));
          await tx`insert into ${tx(t)} ${tx(chunk, ...cols)}`;
        }
      }
      // Count check inside the transaction: any mismatch rolls everything back.
      for (const t of TABLES) {
        const [{ n }] = await tx`select count(*)::int as n from ${tx(t)}`;
        if (n !== plan.rows[t].length) throw new Error(`${t}: ${n} rows in the database, ${plan.rows[t].length} expected`);
      }
    });

    console.log("Inserted (committed in one transaction):");
    for (const t of TABLES) console.log(`  ${t.padEnd(24)} ${plan.rows[t].length}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/* ----------------------------------- main ---------------------------------- */

async function main() {
  const source = REDIS_URL && REDIS_TOKEN ? redisSource() : localSource();
  const dbUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || "";
  const targetLabel = dbUrl ? `${hostOf(dbUrl)}${APPLY ? "" : " (dry run: not connected)"}` : "not set (DATABASE_URL_UNPOOLED / DATABASE_URL)";

  console.log(APPLY ? "Mode: APPLY" : "Mode: DRY RUN (nothing is written)");
  const stores = await readStores(source);
  const uploads = await source.listUploads();
  const plan = buildPlan(stores, uploads);
  printReport(plan, stores, source.label, targetLabel);

  if (!APPLY) return;
  const blocking = plan.problems.filter((p) => p.level === "blocking").length;
  if (blocking) throw new Error(`refusing to apply: ${blocking} blocking problems (see above)`);
  if (!dbUrl) throw new Error("--apply needs DATABASE_URL_UNPOOLED or DATABASE_URL");
  await applyPlan(plan, dbUrl);
}

main().catch((err) => {
  console.error(`\nFailed: ${err.message}`);
  process.exitCode = 1;
});
