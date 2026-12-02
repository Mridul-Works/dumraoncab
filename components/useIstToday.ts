"use client";

import { useSyncExternalStore } from "react";
import { istDate } from "@/lib/bookingTypes";

const noop = () => () => {};

// Today's date in India ("YYYY-MM-DD"), read in the browser after hydration.
// The booking pages are static, so a date computed at render time would be the
// build date — and toISOString() alone is UTC, a day behind before 05:30 IST.
export function useIstToday(): string | undefined {
  return useSyncExternalStore(noop, () => istDate(), () => undefined);
}
