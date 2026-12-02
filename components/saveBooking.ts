"use client";

// Logs a website booking request for the admin panel. Resolves to false when the
// server didn't store it (offline, rejected, server error) so the form can say so.
export async function saveBooking(fields: Record<string, FormDataEntryValue | string | null>): Promise<boolean> {
  try {
    const res = await fetch("/api/bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify(fields),
    });
    return res.ok;
  } catch {
    return false;
  }
}
