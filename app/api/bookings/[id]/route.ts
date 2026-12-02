import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/adminAuth";
import { BOOKING_STATUSES, type Booking, type BookingPatch } from "@/lib/bookingTypes";
import { deleteBooking, updateBooking } from "@/lib/store";

type Ctx = { params: Promise<{ id: string }> };

const unauthorized = () => NextResponse.json({ ok: false, error: "Unauthorized." }, { status: 401 });

// Admin: change status, the internal note, the cancel reason (Figma 3.7) or
// who drives it (Figma 3.6). Empty strings clear the driver/vendor fields.
export async function PATCH(request: Request, { params }: Ctx) {
  if (!(await isAuthed())) return unauthorized();

  const { id } = await params;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }

  const patch: BookingPatch = {};
  if (body.status !== undefined) {
    if (!BOOKING_STATUSES.includes(body.status as Booking["status"])) {
      return NextResponse.json({ ok: false, error: "Unknown status." }, { status: 400 });
    }
    patch.status = body.status as Booking["status"];
  }
  if (typeof body.adminNote === "string") patch.adminNote = body.adminNote.trim().slice(0, 1000);
  // Add or take back one line of the internal note against its *current* text, so
  // an edit made elsewhere meanwhile isn't overwritten by a stale copy.
  const appendLine = typeof body.appendNote === "string" ? body.appendNote.trim().slice(0, 300) : "";
  const removeLine = typeof body.removeNoteLine === "string" ? body.removeNoteLine.trim() : "";
  const noteEdit = appendLine || removeLine
    ? (b: Booking) => {
        const lines = (b.adminNote ?? "").split("\n").filter((l) => !removeLine || l.trim() !== removeLine);
        if (appendLine) lines.push(appendLine);
        b.adminNote = lines.filter((l) => l.trim()).join("\n").slice(0, 1000);
      }
    : undefined;
  const text = (key: "cancelReason" | "driverName" | "driverMobile" | "vendorId" | "vendorCarId", max: number) => {
    const v = body[key];
    if (typeof v === "string") patch[key] = v.trim().slice(0, max) || undefined;
  };
  text("cancelReason", 200);
  text("driverName", 80);
  text("driverMobile", 20);
  text("vendorId", 64);
  text("vendorCarId", 64);
  if (Object.keys(patch).length === 0 && !noteEdit) {
    return NextResponse.json({ ok: false, error: "Nothing to update." }, { status: 400 });
  }

  const booking = await updateBooking(id, patch, { edit: noteEdit });
  if (!booking) return NextResponse.json({ ok: false, error: "Booking not found." }, { status: 404 });
  return NextResponse.json({ ok: true, booking });
}

// Admin: remove a booking (spam, duplicates, tests).
export async function DELETE(_request: Request, { params }: Ctx) {
  if (!(await isAuthed())) return unauthorized();
  const { id } = await params;
  if (!(await deleteBooking(id))) {
    return NextResponse.json({ ok: false, error: "Booking not found." }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
