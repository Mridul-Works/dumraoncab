import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/adminAuth";
import { addBooking, listBookings } from "@/lib/store";
import { istDate, phoneDigits } from "@/lib/bookingTypes";

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
// Indian mobiles in the admin's format, "+91 94311 80276"; anything else as typed.
const fmtPhone = (raw: string) => {
  const d = phoneDigits(raw);
  return d ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : raw;
};

// Light flood guard for the public endpoint: at most 8 requests per client per 10 minutes.
// (Per-process memory; good enough to stop a script hammering the admin queue.)
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 8;
const hits = new Map<string, number[]>();
function tooMany(request: Request): boolean {
  const key = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "local";
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.delete(hits.keys().next().value!);
  return recent.length > MAX_PER_WINDOW;
}

// Public: the site's forms post here (alongside opening WhatsApp) so the
// admin panel has a record of every request made through the website.
export async function POST(request: Request) {
  if (tooMany(request)) {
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
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < istDate())) {
    return NextResponse.json({ ok: false, error: "Please pick today or a later date." }, { status: 400 });
  }
  if (time && !/^\d{2}:\d{2}$/.test(time)) {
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
