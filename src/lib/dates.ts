/**
 * Shared date display helpers (PRD 31).
 *
 * Every member-facing date should go through here so the site reads one way:
 * "July 4, 1968", "Jun 14 – 20, 2026", "June 1 – August 31". Raw ISO strings
 * read as computer output to an older reader, and before this file the app
 * formatted dates five different ways.
 *
 * Inputs are the strings the database hands us: "YYYY-MM-DD" dates (or the
 * date part of a timestamp) and "MM-DD" peak-window bounds. Parsing is done
 * by hand rather than with `new Date(...)` so that ancestors' dates (years
 * below 100 and pre-1900 years) and the local timezone can't shift a day.
 */

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

type Ymd = { y: number; m: number; d: number };

/** Parse the leading "YYYY-MM-DD" of a date or timestamp string; null if not one. */
export function parseIsoDate(iso: string | null | undefined): Ymd | null {
  if (!iso) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { y, m, d };
}

/** The full month name for 1-12, or null. */
export function monthName(month: number): string | null {
  return MONTHS[month - 1] ?? null;
}

/** "July 4, 1968". Returns null when the input isn't an ISO date. */
export function formatLongDate(iso: string | null | undefined): string | null {
  const p = parseIsoDate(iso);
  if (!p) return null;
  return `${MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
}

/** "Jul 4" (no year). Falls back to the input when it isn't an ISO date. */
export function formatShortDate(iso: string): string {
  const p = parseIsoDate(iso);
  if (!p) return iso;
  return `${MONTHS_SHORT[p.m - 1]} ${p.d}`;
}

/** "June 1" from a peak-window bound "06-01"; falls back to the input. */
export function formatMonthDay(mmdd: string): string {
  const match = /^(\d{2})-(\d{2})$/.exec(mmdd);
  if (!match) return mmdd;
  const name = MONTHS[Number(match[1]) - 1];
  return name ? `${name} ${Number(match[2])}` : mmdd;
}

/** "June 1 – August 31" for a recurring MM-DD peak window. */
export function formatPeakWindow(range: { start: string; end: string }): string {
  return `${formatMonthDay(range.start)} – ${formatMonthDay(range.end)}`;
}

function dayBefore(p: Ymd): Ymd {
  const t = new Date(Date.UTC(2000, p.m - 1, p.d));
  t.setUTCFullYear(p.y);
  t.setUTCDate(t.getUTCDate() - 1);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function daysBetween(a: Ymd, b: Ymd): number {
  const ta = new Date(Date.UTC(2000, a.m - 1, a.d));
  ta.setUTCFullYear(a.y);
  const tb = new Date(Date.UTC(2000, b.m - 1, b.d));
  tb.setUTCFullYear(b.y);
  return Math.round((tb.getTime() - ta.getTime()) / 86_400_000);
}

/**
 * A stay as the nights it holds. `end_date` is EXCLUSIVE (checkout), so we show
 * first night to last night: "Jun 14 – 20, 2026" reads as 7 nights and doesn't
 * suggest the booker holds the checkout day.
 *
 *   same month:  "Jun 14 – 20, 2026"
 *   same year:   "Jun 28 – Jul 3, 2026"
 *   across years "Dec 28, 2026 – Jan 2, 2027"
 *   one night:   "Jun 14, 2026"
 */
export function formatStayRange(startIso: string, endIsoExclusive: string): string {
  const s = parseIsoDate(startIso);
  const e = parseIsoDate(endIsoExclusive);
  if (!s || !e) return `${startIso} – ${endIsoExclusive}`;
  const last = daysBetween(s, e) > 1 ? dayBefore(e) : s;
  const sm = MONTHS_SHORT[s.m - 1];
  const lm = MONTHS_SHORT[last.m - 1];
  if (s.y === last.y && s.m === last.m && s.d === last.d) {
    return `${sm} ${s.d}, ${s.y}`;
  }
  if (s.y === last.y && s.m === last.m) {
    return `${sm} ${s.d} – ${last.d}, ${s.y}`;
  }
  if (s.y === last.y) {
    return `${sm} ${s.d} – ${lm} ${last.d}, ${s.y}`;
  }
  return `${sm} ${s.d}, ${s.y} – ${lm} ${last.d}, ${last.y}`;
}
