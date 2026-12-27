// Booking types and date helpers. The booking rules (conflicts, peak dates, who
// may do what) are in the database, in change_booking(): see
// src/lib/booking-changes.ts.

export type { Booking, BookingStatus, PeakPeriodRange } from "@/lib/db/schema";

/**
 * Parse an ISO YYYY-MM-DD as a local-midnight Date. Server-side this avoids
 * the timezone footgun where `new Date("2026-07-04")` is UTC midnight and
 * may render as July 3 in negative offsets.
 */
export function parseIsoDate(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const dt = new Date(y, mo - 1, d);
  if (
    dt.getFullYear() !== y ||
    dt.getMonth() !== mo - 1 ||
    dt.getDate() !== d
  ) {
    return null;
  }
  return dt;
}

/**
 * Format a Date as YYYY-MM-DD in the *local* time zone — matches the parser
 * above. Used when we need to feed dates into Supabase date columns.
 */
export function formatIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
