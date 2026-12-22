import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/adminAuth";
import { addBooking, listBookings } from "@/lib/store";
import { istDate, phoneDigits } from "@/lib/bookingTypes";
import { bump, clientIp } from "@/lib/rateLimit";

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
// "YYYY-MM-DD" that is a real day: 2026-02-31 matches the shape but rolls over, so the round trip fails.
const isCalendarDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
// Indian mobiles in the admin's format, "+91 94311 80276"; anything else as typed.
const fmtPhone = (raw: string) => {
  const d = phoneDigits(raw);
  return d ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : raw;
};

// Light flood guard for the public endpoint: at most 8 requests per client per 10 minutes,
// and 300 from all clients together. Shared rate-limit store, so every server instance counts.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 8;
const MAX_ALL_PER_WINDOW = 300;
// The address is counted first; a request over its own limit doesn't use up the overall one.
async function tooMany(request: Request): Promise<boolean> {
  const byIp = await bump(`booking-post:ip:${clientIp(request.headers)}`, WINDOW_MS);
  if (byIp.count > MAX_PER_WINDOW) return true;
  const all = await bump("booking-post:all", WINDOW_MS);
  return all.count > MAX_ALL_PER_WINDOW;
}

// Public: the site's forms post here (alongside opening WhatsApp) so the
// admin panel has a record of every request made through the website.
export async function POST(request: Request) {
  if (await tooMany(request)) {
    return NextResponse.json({ ok: false, error: "Too many requests. Please call us instead." }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }

  const from = str(body.from);
  const service = str(body.service, 60);
  if (!from || !service) {
    return NextResponse.json({ ok: false, error: "Missing trip details." }, { status: 400 });
  }
  const date = str(body.date, 20);
  const time = str(body.time, 20);
  // Dates are "YYYY-MM-DD" from a date input; a trip can't start before today (India time).
  if (date && (!isCalendarDate(date) || date < istDate())) {
    return NextResponse.json({ ok: false, error: "Please pick today or a later date." }, { status: 400 });
  }
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return NextResponse.json({ ok: false, error: "Invalid time." }, { status: 400 });
  }

  const booking = await addBooking({
    source: body.source === "booking-form" ? "booking-form" : "hero-widget",
    service,
    name: str(body.name, 80),
    phone: fmtPhone(str(body.phone, 20)),
    from,
    to: str(body.to),
    date,
    time,
    car: str(body.car, 60),
    notes: str(body.notes, 500),
  });

  return NextResponse.json({ ok: true, id: booking.id }, { status: 201 });
}

// Admin only: full list, newest first.
export async function GET() {
  if (!(await isAuthed())) {
    return NextResponse.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  }
  return NextResponse.json({ ok: true, bookings: await listBookings() });
}
