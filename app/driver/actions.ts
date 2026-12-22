"use server";

import { randomUUID } from "crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { refresh, revalidatePath } from "next/cache";
import {
  DEMO_MOBILE,
  endDriverSession,
  isDemoShortcut,
  mobileDigits,
  requireDriverSession,
  sendCode,
  showMobile,
  startDriverSession,
  verifyCode,
} from "@/lib/driverAuth";
import {
  deleteDraft,
  getDraft,
  getMyBooking,
  getPrefs,
  isOffer,
  isOfferExpired,
  listMyBookings,
  patchTrip,
  PHOTO_SIDES,
  requireApproved,
  requireVendor,
  saveTripPhoto,
  setPrefs,
  updateDraft,
  type PhotoSide,
} from "@/lib/driverTrips";
import { updateBooking } from "@/lib/store";
import { addVendor, findVendorByMobile, updateVendor } from "@/lib/vendors";
import { CAR_DOCS, DOC_LABELS, PERSON_DOCS, type VendorCar, type VendorDoc } from "@/lib/vendorTypes";
import { saveVendorDoc } from "@/lib/vendorDocs";
import { addDriverEntry, getEntry, resubmitDriverEntry, type DriverEntryInput } from "@/lib/journal";
import { PAUSED_MESSAGE } from "@/lib/db";
import { getCompany } from "@/lib/company";
import { istDate, phoneDigits, type Booking } from "@/lib/bookingTypes";
import { declineReasons, EXPENSE_KINDS, lastOdometer, meterProblem } from "@/components/driver/rules";
import { expiredDoc } from "@/components/driver/format";

// Server Actions for the driver app (/driver, Figma Flow 10). Every action
// re-checks the signed driver session and only touches the driver's own data.

export type ActionState = { error?: string; ok?: boolean; triesLeft?: number; devCode?: string; resendIn?: number; blockedMin?: number } | undefined;

const PENDING = "dc_driver_m"; // mobile waiting for its code
const DEV_CODE = "dc_driver_dev"; // development only: code shown on 10.3
const BLOCKED = "dc_driver_blocked"; // the last send was refused (10.5 Too many codes asked)

const str = (fd: FormData, key: string, max = 200) => {
  const v = fd.get(key);
  return typeof v === "string" ? v.trim().slice(0, max) : "";
};
// Above 10 million counts as blank (NaN), so the caller's "type the …" message shows
// instead of a value that overflows the 32-bit integer columns.
const int = (fd: FormData, key: string) => {
  const n = Number(str(fd, key, 20).replace(/[₹,\s]/g, ""));
  return Number.isFinite(n) && str(fd, key) !== "" && n <= 10_000_000 ? Math.max(0, Math.round(n)) : NaN;
};
const fileOf = (fd: FormData, key = "file") => {
  const f = fd.get(key);
  return f instanceof File && f.size > 0 ? f : null;
};

function touched() {
  revalidatePath("/driver", "layout");
  revalidatePath("/admin", "layout");
}

/* --------------------------------- sign in --------------------------------- */

const shortCookie = { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/driver", maxAge: 15 * 60 };
// These cookies live on /driver, so deleting them must name that path too.
const dropShort = (jar: Awaited<ReturnType<typeof cookies>>, name: string) => jar.delete({ name, path: "/driver" });

export async function requestCode(_prev: ActionState, fd: FormData): Promise<ActionState> {
  // Demo shortcut (lib/driverAuth.ts): 111 → straight in as the demo driver.
  if (isDemoShortcut(str(fd, "mobile", 20))) {
    await startDriverSession(DEMO_MOBILE);
    redirect("/driver");
  }
  const mobile = mobileDigits(str(fd, "mobile", 20));
  if (!mobile) return { error: "Enter your 10-digit mobile number." };
  const res = await sendCode(mobile).catch((err: Error) => {
    console.error("[driver-app] sign-in failed:", err);
    return { ok: false as const, error: "Sign-in isn’t working right now. Please call the office." };
  });
  const jar = await cookies();
  // 10.5: too many codes for this number — the code screen says how long to wait.
  if (!res.ok && "blockedMin" in res && res.blockedMin) {
    jar.set(PENDING, mobile, shortCookie);
    jar.set(BLOCKED, "1", shortCookie);
    dropShort(jar, DEV_CODE); // no new code was sent; don't show an old one
    redirect("/driver/code");
  }
  if (!res.ok) return { error: res.error };
  jar.set(PENDING, mobile, shortCookie);
  dropShort(jar, BLOCKED);
  if (res.devCode) jar.set(DEV_CODE, res.devCode, shortCookie);
  else dropShort(jar, DEV_CODE);
  redirect("/driver/code");
}

export async function resendCode(): Promise<ActionState> {
  const jar = await cookies();
  const mobile = mobileDigits(jar.get(PENDING)?.value ?? "");
  if (!mobile) redirect("/driver/sign-in");
  const res = await sendCode(mobile).catch((err: Error) => {
    console.error("[driver-app] resend failed:", err);
    return { ok: false as const, error: "Sign-in isn’t working right now. Please call the office.", resendIn: undefined };
  });
  if (!res.ok) return { error: res.error, resendIn: res.resendIn, blockedMin: "blockedMin" in res ? res.blockedMin : undefined };
  if (res.devCode) jar.set(DEV_CODE, res.devCode, shortCookie);
  return { ok: true, resendIn: res.resendIn, devCode: res.devCode };
}

export async function confirmCode(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const jar = await cookies();
  const mobile = mobileDigits(jar.get(PENDING)?.value ?? "");
  if (!mobile) redirect("/driver/sign-in");
  const res = await verifyCode(mobile, str(fd, "code", 6));
  if (!res.ok) return { error: res.error, triesLeft: res.triesLeft };
  dropShort(jar, PENDING);
  dropShort(jar, DEV_CODE);
  dropShort(jar, BLOCKED);
  await startDriverSession(mobile);
  redirect("/driver");
}

export async function signOut() {
  await endDriverSession();
  const jar = await cookies();
  for (const name of [PENDING, DEV_CODE, BLOCKED]) dropShort(jar, name);
  redirect("/driver/welcome");
}

/* ------------------------------- join (sign-up) ------------------------------- */

// Sign-up screens are for numbers that aren't a vendor yet.
async function requireNewDriver(): Promise<string> {
  const { mobile } = await requireDriverSession();
  if (await findVendorByMobile(mobile)) redirect("/driver");
  return mobile;
}

export async function saveDetails(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const mobile = await requireNewDriver();
  const name = str(fd, "name", 80);
  const place = str(fd, "place", 160);
  const upi = str(fd, "upi", 60);
  const carChoice = str(fd, "car") === "company" ? "company" : "own";
  if (name.length < 3) return { error: "Write your full name, as on your licence." };
  if (!place) return { error: "Write where you live." };
  if (!/^[\w.\-]{2,}@[a-z]{2,}$/i.test(upi)) return { error: "Write your UPI ID, like name@ybl." };
  await updateDraft(mobile, (d) => Object.assign(d, { name, place, upi, carChoice }));
  redirect("/driver/join/documents");
}

const DOC_KINDS: VendorDoc["kind"][] = [...PERSON_DOCS, ...CAR_DOCS];

// Upload one document photo: during sign-up it goes to the draft; for a signed-up
// driver it replaces the stored one and waits for the office to check it.
export async function uploadDoc(fd: FormData): Promise<ActionState> {
  const { mobile } = await requireDriverSession();
  const kind = str(fd, "kind") as VendorDoc["kind"];
  const carId = str(fd, "car", 60);
  const file = fileOf(fd);
  if (!DOC_KINDS.includes(kind)) return { error: "Unknown document." };
  if (!file) return { error: "Take a photo first." };
  const saved = await saveVendorDoc(file);
  if ("error" in saved) return { error: saved.error };
  const doc: VendorDoc = { kind, status: "review", file: saved.file, fileName: saved.fileName, sizeKb: saved.sizeKb, uploadedAt: saved.uploadedAt };

  const put = (list: VendorDoc[]) => {
    const i = list.findIndex((d) => d.kind === kind);
    const prev = i >= 0 ? list[i] : undefined;
    // Keep what the office typed (number, note); the new photo needs checking again.
    // The old expiry stays until the office types the new one, so trips stay
    // paused (10.47) until the new paper is checked.
    const next: VendorDoc = { ...prev, ...doc, reason: undefined };
    if (kind === "photo") next.status = "verified";
    if (i >= 0) list[i] = next;
    else list.push(next);
  };

  const vendor = await findVendorByMobile(mobile);
  if (vendor) {
    const ok = await updateVendor(vendor.id, (v) => {
      if (carId) {
        const car = v.cars.find((c) => c.id === carId);
        if (car) put(car.docs);
      } else put(v.docs);
      v.history = [...(v.history ?? []), { at: new Date().toISOString(), text: `Uploaded ${DOC_LABELS[kind]} in the driver app`, by: "vendor" }];
    });
    if (!ok) return { error: "Could not save. Try again." };
  } else {
    await updateDraft(mobile, (d) => {
      if (kind === "photo") d.photo = { ...doc, status: "verified" };
      else if (carId) {
        const car = d.cars.find((c) => c.id === carId);
        if (car) put(car.docs);
      } else put(d.docs);
    });
  }
  touched();
  refresh();
  return { ok: true };
}

const CAR_TYPES = ["SUV", "MUV", "Sedan", "Hatchback", "Tempo Traveller", "Bus"];
const FUELS = ["Diesel", "Petrol", "CNG", "EV"];

export async function setCarCount(count: number) {
  const mobile = await requireNewDriver();
  const n = Math.max(1, Math.min(10, Math.round(count)));
  let added: string | undefined;
  await updateDraft(mobile, (d) => {
    while (d.cars.length < n) {
      added = randomUUID();
      d.cars.push({ id: added, model: "", number: "", type: "SUV", fuel: "Diesel", seats: 7, year: new Date().getFullYear(), docs: [] });
    }
    // Only cars with nothing filled in are removed.
    while (d.cars.length > n && !d.cars[d.cars.length - 1].model && !d.cars[d.cars.length - 1].docs.length) d.cars.pop();
  });
  if (added) redirect(`/driver/join/cars/${added}`);
  refresh();
}

export async function saveCar(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const mobile = await requireNewDriver();
  const id = str(fd, "id", 60);
  const model = str(fd, "model", 60);
  // "BR-44-CD-5678" and "br.44.cd.5678" mean the same plate.
  const number = str(fd, "number", 20).toUpperCase().replace(/[-.]/g, " ").replace(/\s+/g, " ").trim();
  const type = CAR_TYPES.includes(str(fd, "type")) ? str(fd, "type") : "SUV";
  const fuel = FUELS.includes(str(fd, "fuel")) ? str(fd, "fuel") : "Diesel";
  const seats = int(fd, "seats");
  const year = int(fd, "year");
  if (!model) return { error: "Write the car model, like Maruti Ertiga." };
  // State plates (BR 44 CD 5678) and Bharat-series plates (22 BH 1234 AA).
  if (!/^[A-Z]{2}\s?\d{1,2}\s?[A-Z]{0,3}\s?\d{3,4}$/.test(number) && !/^\d{2}\s?BH\s?\d{4}\s?[A-Z]{1,2}$/.test(number)) return { error: "Write the number plate, like BR 44 CD 5678." };
  if (!(seats >= 2 && seats <= 30)) return { error: "Write the number of seats." };
  if (!(year >= 1995 && year <= new Date().getFullYear() + 1)) return { error: "Write the year the car was made." };
  const done = await updateDraft(mobile, (d) => {
    const car = d.cars.find((c) => c.id === id);
    if (car) Object.assign(car, { model, number, type, fuel, seats, year });
  });
  if (!done.cars.some((c) => c.id === id)) return { error: "That car was removed. Go back to Your cars." };
  refresh();
  return { ok: true };
}

export async function uploadCarPhoto(fd: FormData): Promise<ActionState> {
  const { mobile } = await requireDriverSession();
  const carId = str(fd, "car", 60);
  const side = str(fd, "side") as PhotoSide;
  const file = fileOf(fd);
  if (!PHOTO_SIDES.includes(side) || !file) return { error: "Take a photo first." };
  const saved = await saveVendorDoc(file);
  if ("error" in saved) return { error: saved.error };
  const vendor = await findVendorByMobile(mobile);
  if (vendor) {
    if (!vendor.cars.some((c) => c.id === carId)) return { error: "Unknown car." };
    await setPrefs(vendor.id, (p) => {
      const all = (p.carPhotos ??= {});
      all[carId] = { ...all[carId], [side]: saved.file, at: saved.uploadedAt };
    });
  } else {
    await updateDraft(mobile, (d) => {
      d.carPhotos[carId] = { ...d.carPhotos[carId], [side]: saved.file, at: saved.uploadedAt };
    });
  }
  refresh();
  return { ok: true };
}

export async function submitForChecking(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const mobile = await requireNewDriver();
  if (fd.get("agree") !== "on") return { error: "Tick the box to confirm these are your documents." };
  const d = await getDraft(mobile);
  if (!d.name || !d.upi) redirect("/driver/join/details");
  const missing = (["aadhaar", "licence"] as const).filter((k) => !d.docs.some((x) => x.kind === k && x.file));
  if (missing.length) return { error: `Add your ${missing.map((k) => (k === "aadhaar" ? "Aadhaar card" : "driving licence")).join(" and ")} first.` };
  const cars: VendorCar[] = d.carChoice === "own" ? d.cars.filter((c) => c.model && c.number) : [];
  if (d.carChoice === "own" && !cars.length) return { error: "Add your car first." };

  const now = new Date().toISOString();
  let vendor;
  try {
    vendor = await addVendor({
      source: "driver-app",
      kind: d.carChoice === "own" ? "owner" : "driver",
      status: "pending",
      name: d.name,
      mobile: showMobile(mobile),
      whatsapp: true,
      address: { line: d.place, town: "", district: "", state: "Bihar", pin: "" },
      places: [],
      docs: [...(d.photo ? [d.photo] : []), ...d.docs],
      cars,
      upi: d.upi,
      history: [{ at: now, text: "Signed up in the driver app and sent for checking", by: "vendor" }],
    });
  } catch (err) {
    // A double tap on Submit: the database allows one vendor per mobile, so the
    // second save fails while the first one already went through.
    if (!(await findVendorByMobile(mobile))) throw err;
    redirect("/driver/status");
  }
  const photos = Object.fromEntries(Object.entries(d.carPhotos).filter(([id]) => cars.some((c) => c.id === id)));
  if (Object.keys(photos).length) await setPrefs(vendor.id, (p) => void (p.carPhotos = photos));
  await deleteDraft(mobile);
  touched();
  redirect("/driver/status");
}

/* ------------------------------ after approval ------------------------------ */

export async function seenApproved() {
  const { vendor } = await requireVendor();
  await setPrefs(vendor.id, (p) => void (p.seenApproved = true));
  const prefs = await getPrefs(vendor.id);
  // 10.16 "Go to dashboard": the two quick settings (10.17) come first, once.
  redirect(prefs.settingsDone ? "/driver/dashboard" : "/driver/settings");
}

export async function finishSettings() {
  const { vendor } = await requireVendor();
  await setPrefs(vendor.id, (p) => void (p.settingsDone = true));
  redirect("/driver/dashboard"); // 10.17 → Dashboard (10.18)
}

/* ----------------------------------- today ----------------------------------- */

export async function setAvailable(on: boolean) {
  const { vendor } = await requireApproved();
  await setPrefs(vendor.id, (p) => void (p.available = on));
  touched();
  refresh();
}

export async function acceptTrip(id: string): Promise<{ error?: string }> {
  const { vendor } = await requireApproved();
  // Paused drivers (suspended, or a document ran out) take no new trips — a stale
  // screen that still shows the request must not get round that.
  if (vendor.status !== "approved" || expiredDoc(vendor)) return { error: "Your trips are paused. Call the office." };
  const b = await getMyBooking(id, vendor.id);
  // Too late (10.27), or the office moved it.
  if (!b || !isOffer(b) || isOfferExpired(b)) return { error: "This trip is no longer waiting for you." };
  await patchTrip(id, vendor.id, (t) => Object.assign(t, { stage: "accepted", answeredAt: new Date().toISOString() }));
  touched();
  redirect(`/driver/trip/${id}`);
}

export async function declineTrip(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const { vendor } = await requireApproved();
  const id = str(fd, "id", 60);
  const reason = str(fd, "reason");
  if (!declineReasons.includes(reason)) return { error: "Pick a reason." };
  const b = await getMyBooking(id, vendor.id);
  if (!b || !isOffer(b)) return { error: "This trip is no longer waiting for you." };
  await patchTrip(id, vendor.id, (t) => Object.assign(t, { stage: "declined", declineReason: reason, answeredAt: new Date().toISOString() }));
  touched();
  // Stay on the Dashboard or Today, wherever the request was answered.
  refresh();
  return { ok: true };
}

// "Trip moved" notice closed: don't show it again.
export async function closeMoved(id: string) {
  const { vendor } = await requireApproved();
  await updateBooking(id, {}, {
    touch: false,
    edit: (b) => {
      if (b.movedFrom?.vendorId !== vendor.id) return false;
      b.movedFrom.seen = true;
    },
  });
  touched();
  redirect("/driver/dashboard");
}

export async function closeCancelled(id: string) {
  const { vendor } = await requireApproved();
  await patchTrip(id, vendor.id, (t) => void (t.cancelSeen = true));
  touched();
  redirect("/driver/dashboard"); // 10.47 Back to dashboard
}

/* ----------------------------------- trip ----------------------------------- */

async function myTrip(id: string) {
  const { vendor } = await requireApproved();
  const b = await getMyBooking(id, vendor.id);
  if (!b || b.status === "cancelled" || !b.trip || b.trip.stage === "offered" || b.trip.stage === "declined") redirect("/driver/dashboard");
  return { vendor, b };
}

// Each step only from the stage before it, and nothing once sent to the office.
// A stale or back-button form (e.g. "Start trip" resubmitted mid-trip) would
// otherwise roll the trip back and overwrite its readings.
const atStage = (b: Booking, ...stages: string[]) => !!b.trip && !b.trip.sentAt && stages.includes(b.trip.stage);

// UPI and "paid at office" amounts follow the bill; cash is what the driver typed.
const syncCollected = (t: NonNullable<Booking["trip"]>, b: Booking) => {
  if (t.paidAt && t.payment === "upi") t.collected = amountDue({ ...b, trip: t });
};

export async function startTrip(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, "id", 60);
  const { vendor, b } = await myTrip(id);
  if (!atStage(b, "accepted")) redirect(`/driver/trip/${id}`);
  const km = int(fd, "km");
  if (!Number.isFinite(km) || km <= 0) return { error: "Type the km shown on the meter." };
  const last = lastOdometer(await listMyBookings(vendor.id), b.vendorCarId, id);
  const problem = meterProblem(km, last);
  // A reading that doesn't fit the last trip needs the driver's say-so (the last
  // one may have been mistyped — refusing outright would lock the car out). It's
  // flagged in the diary for the office to check against the meter photo.
  const confirmed = fd.get("meterConfirmed") === "on";
  if (problem && !confirmed) return { error: problem };
  const photo = await saveTripPhoto(fd.get("photo"));
  if ("error" in photo) return { error: `Photo of the meter: ${photo.error}` };
  await patchTrip(id, vendor.id, (t) =>
    Object.assign(t, { stage: "to-pickup", startKm: km, startPhoto: photo.file, startedAt: new Date().toISOString(), meterConfirmed: problem ? true : undefined }),
  );
  touched();
  redirect(`/driver/trip/${id}`);
}

export async function arrived(id: string) {
  const { vendor } = await myTrip(id);
  await patchTrip(id, vendor.id, (t) => {
    if (t.stage === "to-pickup") Object.assign(t, { stage: "waiting", arrivedAt: new Date().toISOString() });
  });
  touched();
  redirect(`/driver/trip/${id}`);
}

export async function whatsappSent(id: string) {
  const { vendor } = await myTrip(id);
  await patchTrip(id, vendor.id, (t) => void (t.whatsappAt = new Date().toISOString()));
  refresh();
}

export async function onBoard(id: string) {
  const { vendor } = await myTrip(id);
  await patchTrip(id, vendor.id, (t) => {
    if (t.stage === "waiting") Object.assign(t, { stage: "on-trip", boardedAt: new Date().toISOString() });
  });
  touched();
  redirect(`/driver/trip/${id}`);
}

export async function customerNotComing(id: string) {
  const { vendor } = await myTrip(id);
  await patchTrip(id, vendor.id, (t) => void (t.noShowAt = new Date().toISOString()));
  touched();
  refresh();
}

export async function reportLocation(id: string, pos: { lat: number; lng: number } | null) {
  const { vendor } = await requireApproved();
  const b = await getMyBooking(id, vendor.id);
  if (!b?.trip || !["to-pickup", "waiting", "on-trip"].includes(b.trip.stage)) return;
  const ok = pos && Number.isFinite(pos.lat) && Number.isFinite(pos.lng) && Math.abs(pos.lat) <= 90 && Math.abs(pos.lng) <= 180;
  await patchTrip(id, vendor.id, (t) => {
    if (ok) Object.assign(t, { location: { lat: pos!.lat, lng: pos!.lng, at: new Date().toISOString() }, locationOff: false });
    else t.locationOff = true;
  });
}

export async function addExpense(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, "id", 60);
  const { vendor, b } = await myTrip(id);
  if (!atStage(b, "to-pickup", "waiting", "on-trip", "ended", "paid")) return { error: "This trip was already sent to the office." };
  const kind = str(fd, "kind");
  const amount = int(fd, "amount");
  if (!EXPENSE_KINDS.includes(kind)) return { error: "Pick toll, parking or fuel." };
  if (!(amount > 0 && amount <= 50000)) return { error: "Type the amount paid." };
  const photo = await saveTripPhoto(fd.get("receipt"));
  if ("error" in photo) return { error: `Receipt photo: ${photo.error}` };
  await patchTrip(id, vendor.id, (t) => {
    t.expenses = [...(t.expenses ?? []), { kind, amount, note: str(fd, "place", 60) || undefined, receipt: photo.file, at: new Date().toISOString() }];
    syncCollected(t, b);
  });
  touched();
  refresh();
  return { ok: true };
}

export async function removeExpense(id: string, index: number) {
  const { vendor, b } = await myTrip(id);
  await patchTrip(id, vendor.id, (t) => {
    if (t.sentAt) return;
    t.expenses = (t.expenses ?? []).filter((_, i) => i !== index);
    syncCollected(t, b);
  });
  refresh();
}

export async function endTrip(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, "id", 60);
  const { vendor, b } = await myTrip(id);
  // From "On trip", or a correction after ending (before it goes to the office).
  if (!atStage(b, "on-trip", "ended", "paid")) redirect(`/driver/trip/${id}`);
  const km = int(fd, "km");
  const start = b.trip!.startKm ?? 0;
  if (!Number.isFinite(km) || km <= 0) return { error: "Type the km shown on the meter." };
  if (km <= start) return { error: `Lower than the start of this trip, ${start.toLocaleString("en-IN")} km. Check the meter again.` };
  if (km - start > 3000) return { error: "That is a very big jump for one trip. Check the meter again." };
  const hadPhoto = !!b.trip!.endPhoto;
  const file = fd.get("photo");
  let endPhoto = b.trip!.endPhoto;
  if (file instanceof File && file.size > 0) {
    const photo = await saveTripPhoto(file);
    if ("error" in photo) return { error: `Meter photo: ${photo.error}` };
    endPhoto = photo.file;
  } else if (!hadPhoto) return { error: "Add a photo of the meter." };
  const editing = !!b.trip!.paidAt;
  await patchTrip(id, vendor.id, (t) => {
    Object.assign(t, { endKm: km, endPhoto, endedAt: t.endedAt ?? new Date().toISOString() });
    if (!editing) t.stage = "ended";
  });
  touched();
  redirect(`/driver/trip/${id}${editing ? "?step=send" : ""}`);
}

export async function collectPayment(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, "id", 60);
  const { vendor, b } = await myTrip(id);
  if (!atStage(b, "ended", "paid")) redirect(`/driver/trip/${id}`);
  const method = str(fd, "method");
  if (!["upi", "cash", "office"].includes(method)) return { error: "Pick how the customer paid." };
  const due = amountDue(b);
  let collected = method === "office" ? 0 : due;
  if (method === "cash") {
    collected = int(fd, "cash");
    if (!(collected >= 0)) return { error: "Type the cash you got." };
  }
  await patchTrip(id, vendor.id, (t) =>
    Object.assign(t, { stage: "paid", payment: method as "upi" | "cash" | "office", collected, paidAt: new Date().toISOString() }),
  );
  touched();
  redirect(`/driver/trip/${id}?step=send`);
}

// What the customer pays: the quote plus the driver's tolls and parking.
function amountDue(b: Booking) {
  return (b.quote ?? 0) + (b.trip?.expenses ?? []).reduce((s, x) => s + x.amount, 0);
}

async function entryInput(b: Booking, vendorId: string, note: string): Promise<DriverEntryInput> {
  const t = b.trip!;
  const company = await getCompany();
  return {
    vendorId,
    carId: b.vendorCarId || b.carId || "",
    date: b.date || istDate(t.startedAt ?? new Date().toISOString()),
    bookingId: b.id,
    customer: b.name,
    phone: phoneDigits(b.phone) || undefined,
    from: b.from,
    to: b.to,
    odoStart: t.startKm,
    odoEnd: t.endKm,
    odoStartPhoto: t.startPhoto,
    odoEndPhoto: t.endPhoto,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    fare: b.quote ?? 0,
    driverCut: t.share,
    expenses: (t.expenses ?? []).map((x) => ({ kind: x.kind, place: x.note, amount: x.amount, receipt: x.receipt, at: x.at })),
    payment:
      t.payment === "upi" || t.payment === "cash"
        ? { method: t.payment, amount: t.collected ?? 0, to: t.payment === "upi" ? company.upi : undefined, at: t.paidAt, received: true }
        : undefined,
    note: [t.payment === "office" ? "Customer pays the office later." : "", t.noShowAt ? "Driver reported the customer late at pickup." : "", t.meterConfirmed ? "Start reading didn't match the last trip; driver confirmed it. Check the meter photo." : "", note].filter(Boolean).join(" "),
  };
}

// 10.36 Send to office → a Trip log entry tagged "From driver app".
export async function sendToOffice(id: string, note: string): Promise<ActionState> {
  const { vendor } = await requireApproved();
  const b = await getMyBooking(id, vendor.id);
  if (!b?.trip) return { error: "Trip not found." };
  if (b.trip.sentAt) return { ok: true }; // already sent (e.g. a retry after coming back online)
  if (b.trip.stage !== "paid") return { error: "Collect the payment first." };
  if (!(b.vendorCarId || b.carId)) return { error: "This trip has no car set. Call the office." };
  let entry;
  try {
    entry = await addDriverEntry(await entryInput(b, vendor.id, note.trim().slice(0, 300)));
  } catch (err) {
    // Known refusals go back to the driver as a message. A thrown error would make
    // the phone treat it as "offline" and keep retrying.
    const msg = err instanceof Error ? err.message : "";
    if (msg === PAUSED_MESSAGE || msg.startsWith("This trip was already sent to the office")) return { error: msg };
    throw err;
  }
  await patchTrip(id, vendor.id, (t) => Object.assign(t, { entryId: entry.id, sentAt: new Date().toISOString() }));
  touched();
  return { ok: true };
}

// 10.39 Fix and send again: a new photo for what the office flagged.
export async function resendFixed(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, "id", 60);
  const { vendor } = await requireApproved();
  const b = await getMyBooking(id, vendor.id);
  const entryId = b?.trip?.entryId;
  const entry = entryId ? await getEntry(entryId) : undefined;
  if (!b?.trip || !entry || entry.vendorId !== vendor.id || entry.status !== "fix") return { error: "Nothing to fix on this trip." };
  if (!(b.vendorCarId || b.carId)) return { error: "This trip has no car set. Call the office." };
  const file = fd.get("photo");
  const target = str(fd, "target"); // "meter", "expense:<index>" or "note"
  // A photo only when the screen asked for one: a receipt fix on a trip with
  // no expenses falls back to a note, and must not demand a photo.
  if (target === "meter" || target.startsWith("expense:")) {
    const photo = await saveTripPhoto(file);
    if ("error" in photo) return { error: photo.error };
    await patchTrip(id, vendor.id, (t) => {
      if (target === "meter") t.endPhoto = photo.file;
      else {
        const i = Number(target.split(":")[1]);
        if (t.expenses?.[i]) t.expenses[i] = { ...t.expenses[i], receipt: photo.file, at: new Date().toISOString() };
      }
    });
  }
  const fresh = (await getMyBooking(id, vendor.id))!;
  const done = await resubmitDriverEntry(entry.id, vendor.id, await entryInput(fresh, vendor.id, str(fd, "note", 300) || entry.note || ""));
  if (!done) return { error: "The office already checked this trip." };
  touched();
  redirect(`/driver/trip/${id}?step=done`);
}
