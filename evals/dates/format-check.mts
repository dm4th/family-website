// Date display checks (PRD 31).
//
// src/lib/dates.ts is now the single formatter for member-facing dates: the
// property calendar, the unified calendar, the admin queue, the booking form,
// the archive, the timeline and stories all route through it. A slip here
// shows up everywhere at once, and the sharp edges (exclusive checkout day,
// month and year boundaries, ancestors' pre-1900 dates) are exactly the ones
// nobody notices by clicking around.
//
// Usage:
//   npx tsx evals/dates/format-check.mts

import {
  formatLongDate,
  formatMonthDay,
  formatPeakWindow,
  formatShortDate,
  formatStayRange,
  parseIsoDate,
} from "@/lib/dates";

let checks = 0;
let failures = 0;

function eq(label: string, got: unknown, want: unknown) {
  checks++;
  if (got !== want) {
    failures++;
    console.error(`FAIL ${label}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`);
  }
}

// Long dates (archive, timeline, stories)
eq("long basic", formatLongDate("1968-07-04"), "July 4, 1968");
eq("long timestamp", formatLongDate("2026-03-03T18:22:00+00:00"), "March 3, 2026");
eq("long pre-1900", formatLongDate("1852-12-01"), "December 1, 1852");
eq("long year < 100 not shifted", formatLongDate("0099-01-15"), "January 15, 99");
eq("long null", formatLongDate(null), null);
eq("long garbage", formatLongDate("circa 1950"), null);
eq("long bad month", formatLongDate("2026-13-01"), null);
eq("parse rejects day 0", parseIsoDate("2026-01-00"), null);

// Short dates (booking form)
eq("short", formatShortDate("2026-07-01"), "Jul 1");
eq("short fallback", formatShortDate("nope"), "nope");

// Peak windows
eq("month-day", formatMonthDay("06-01"), "June 1");
eq("month-day fallback", formatMonthDay("6-1"), "6-1");
eq("peak window", formatPeakWindow({ start: "06-01", end: "08-31" }), "June 1 – August 31");
eq("peak window wraps year", formatPeakWindow({ start: "12-20", end: "01-05" }), "December 20 – January 5");

// Stay ranges: end is EXCLUSIVE, so show first night to last night
eq("stay same month", formatStayRange("2026-06-14", "2026-06-21"), "Jun 14 – 20, 2026");
eq("stay across months", formatStayRange("2026-06-28", "2026-07-04"), "Jun 28 – Jul 3, 2026");
eq("stay checkout on 1st", formatStayRange("2026-06-25", "2026-07-01"), "Jun 25 – 30, 2026");
eq("stay across years", formatStayRange("2026-12-28", "2027-01-03"), "Dec 28, 2026 – Jan 2, 2027");
eq("stay checkout Jan 1", formatStayRange("2026-12-28", "2027-01-01"), "Dec 28 – 31, 2026");
eq("stay one night", formatStayRange("2026-06-14", "2026-06-15"), "Jun 14, 2026");
eq("stay leap Feb", formatStayRange("2028-02-27", "2028-03-01"), "Feb 27 – 29, 2028");
eq("stay non-leap Feb", formatStayRange("2027-02-27", "2027-03-01"), "Feb 27 – 28, 2027");
eq("stay no em-dash", formatStayRange("2026-06-14", "2026-06-21").includes("—"), false);

console.log(`${checks - failures}/${checks} date checks passed`);
if (failures > 0) process.exit(1);
