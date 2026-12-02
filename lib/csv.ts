// One CSV cell. Excel/Sheets would run a cell starting with = + - @ as a formula,
// so those get a leading ' — except plain numbers (a loss shows as -350, and must
// stay a number so columns still sum) and phone numbers (+91 94311 80276).
export function csvCell(value: string | number | undefined | null): string {
  const v = value == null ? "" : String(value);
  const harmless = /^-?\d+(\.\d+)?$/.test(v) || /^\+?[\d ]+$/.test(v);
  const safe = !harmless && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}
