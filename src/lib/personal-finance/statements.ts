// Statement lines, and the arithmetic over them (PRD 42, slice 2).
// Browser-safe: no server imports.

import { formatLongDate, monthName, parseIsoDate } from "@/lib/dates";
import { MAX_CENTS, formatMoney, parseMoney, sumCents } from "./money";

export type StatementSection = "income" | "expenses" | "balance_sheet";
export const STATEMENT_SECTIONS: StatementSection[] = [
  "balance_sheet",
  "income",
  "expenses",
];
export function isStatementSection(value: unknown): value is StatementSection {
  return STATEMENT_SECTIONS.includes(value as StatementSection);
}

export type BalanceKind = "asset" | "liability";

/** What a line was worth on a day. `cents` is digits, see money.ts. */
export type Valuation = { asOf: string; cents: string };

/** Something owned or owed. Its values run from oldest to newest. */
export type BalanceDetails = {
  kind: BalanceKind;
  name: string;
  category: string;
  note: string;
  values: Valuation[];
};

/** One amount of income or spending, for a year, a quarter or a month. */
export type FlowDetails = {
  name: string;
  category: string;
  note: string;
  /** "2026", "2026-Q1" or "2026-03". */
  period: string;
  cents: string;
};

export type LineMeta = { id: string; version: number; savedAt: string };
export type BalanceLine = LineMeta & BalanceDetails;
export type FlowLine = LineMeta & FlowDetails;

export const CATEGORIES: Record<BalanceKind | "income" | "expenses", string[]> = {
  asset: [
    "Cash and savings",
    "Investments",
    "Retirement accounts",
    "Real estate",
    "Business interests",
    "Personal property",
    "Other",
  ],
  liability: ["Mortgages", "Loans", "Credit cards", "Taxes owed", "Other"],
  income: [
    "Salary",
    "Pensions and Social Security",
    "Investment income",
    "Rental income",
    "Distributions",
    "Other",
  ],
  expenses: [
    "Housing",
    "Utilities",
    "Insurance",
    "Health care",
    "Food and household",
    "Travel",
    "Taxes",
    "Gifts and giving",
    "Other",
  ],
};

export const MAX_NAME = 120;
export const MAX_NOTE = 1000;
export const MAX_VALUES = 200;

// ── Dates and periods ───────────────────────────────────────────────────────

/** A real calendar day from 1900 on, written YYYY-MM-DD. */
export function isDay(text: string): boolean {
  const p = parseIsoDate(text);
  return (
    p !== null &&
    text.length === 10 &&
    p.y >= 1900 &&
    p.d <= new Date(Date.UTC(p.y, p.m, 0)).getUTCDate()
  );
}

/**
 * The latest day a value can be dated. It is the UTC day plus one, so nobody
 * east of Greenwich is told that their today is in the future.
 */
export function latestDay(now = new Date()): string {
  return new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
}

const PERIOD = /^((?:19|20)\d{2})(?:-(Q[1-4]|0[1-9]|1[0-2]))?$/;

export function isPeriod(text: string): boolean {
  return PERIOD.test(text);
}

export function periodYear(period: string): string {
  return period.slice(0, 4);
}

/** The part of the year a period covers: "" for all of it, "Q1" or "03". */
export function periodPart(period: string): string {
  return period.slice(5);
}

export const PERIOD_PARTS: { value: string; label: string }[] = [
  { value: "", label: "Whole year" },
  { value: "Q1", label: "January to March" },
  { value: "Q2", label: "April to June" },
  { value: "Q3", label: "July to September" },
  { value: "Q4", label: "October to December" },
  ...Array.from({ length: 12 }, (_, i) => ({
    value: String(i + 1).padStart(2, "0"),
    label: monthName(i + 1)!,
  })),
];

export function periodLabel(period: string): string {
  const part = PERIOD_PARTS.find((p) => p.value === periodPart(period));
  return part?.value ? `${part.label} ${periodYear(period)}` : periodYear(period);
}

/** The first and last day a period covers. */
export function periodDays(period: string): { start: string; end: string } {
  const year = periodYear(period);
  const part = periodPart(period);
  const quarter = part.startsWith("Q") ? Number(part[1]) : null;
  const first = quarter ? quarter * 3 - 2 : part ? Number(part) : 1;
  const last = quarter ? quarter * 3 : part ? Number(part) : 12;
  const lastDay = new Date(Date.UTC(Number(year), last, 0)).getUTCDate();
  const mm = (m: number) => String(m).padStart(2, "0");
  return { start: `${year}-${mm(first)}-01`, end: `${year}-${mm(last)}-${lastDay}` };
}

// ── Reading a stored line ───────────────────────────────────────────────────

function isCents(value: unknown): value is string {
  return (
    typeof value === "string" && /^\d{1,14}$/.test(value) && BigInt(value) <= MAX_CENTS
  );
}

function hasText(value: Record<string, unknown>): boolean {
  return (
    typeof value.name === "string" &&
    value.name !== "" &&
    typeof value.category === "string" &&
    typeof value.note === "string"
  );
}

/** Null when it isn't a balance sheet line, so it is never half-counted. */
export function readBalance(value: unknown): BalanceDetails | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!hasText(v) || (v.kind !== "asset" && v.kind !== "liability")) return null;
  if (!Array.isArray(v.values) || v.values.length === 0) return null;
  let previous = "";
  for (const entry of v.values as Partial<Valuation>[]) {
    if (typeof entry?.asOf !== "string" || !isDay(entry.asOf)) return null;
    if (entry.asOf <= previous || !isCents(entry.cents)) return null;
    previous = entry.asOf;
  }
  return value as BalanceDetails;
}

export function readFlow(value: unknown): FlowDetails | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!hasText(v) || !isCents(v.cents)) return null;
  if (typeof v.period !== "string" || !isPeriod(v.period)) return null;
  return value as FlowDetails;
}

// ── Checking what someone typed ─────────────────────────────────────────────

/** Amounts as typed. Everything else is as stored. */
export type BalanceDraft = Omit<BalanceDetails, "values"> & {
  values: { asOf: string; amount: string }[];
};
export type FlowDraft = Omit<FlowDetails, "cents"> & { amount: string };
export type Draft = BalanceDraft | FlowDraft;

type Checked = { ok: true; details: BalanceDetails | FlowDetails } | { ok: false; message: string };

const BAD_AMOUNT = "Enter each amount in dollars, like 1,250,000 or 82.50.";

/** Messages never repeat what was typed: they may end up in a log. */
export function checkDraft(section: StatementSection, input: unknown): Checked {
  const fail = (message: string): Checked => ({ ok: false, message });
  if (typeof input !== "object" || input === null) return fail("That couldn't be read.");
  const d = input as Record<string, unknown>;
  const name = typeof d.name === "string" ? d.name.trim() : "";
  const note = typeof d.note === "string" ? d.note.trim() : "";
  if (!name) return fail("Give this line a name.");
  if (name.length > MAX_NAME) return fail(`Keep the name under ${MAX_NAME} characters.`);
  if (note.length > MAX_NOTE) return fail(`Keep the note under ${MAX_NOTE} characters.`);

  const group =
    section !== "balance_sheet"
      ? section
      : d.kind === "asset" || d.kind === "liability"
        ? d.kind
        : null;
  if (!group) return fail("Choose whether you own this or owe it.");
  const category = d.category;
  if (typeof category !== "string" || !CATEGORIES[group].includes(category)) {
    return fail("Choose a category.");
  }

  if (section !== "balance_sheet") {
    if (typeof d.period !== "string" || !isPeriod(d.period)) {
      return fail("Choose the year this covers.");
    }
    const cents = typeof d.amount === "string" ? parseMoney(d.amount) : null;
    if (cents === null) return fail(BAD_AMOUNT);
    return {
      ok: true,
      details: { name, category, note, period: d.period, cents: cents.toString() },
    };
  }

  if (!Array.isArray(d.values) || d.values.length === 0) return fail("Enter a value.");
  if (d.values.length > MAX_VALUES) {
    return fail(`A line can hold ${MAX_VALUES} values. Remove an old one first.`);
  }
  const values: Valuation[] = [];
  for (const v of d.values as { asOf?: unknown; amount?: unknown }[]) {
    if (typeof v?.asOf !== "string" || !isDay(v.asOf)) {
      return fail("Enter the date this value is for.");
    }
    if (v.asOf > latestDay()) return fail("A value can't be dated in the future.");
    const cents = typeof v.amount === "string" ? parseMoney(v.amount) : null;
    if (cents === null) return fail(BAD_AMOUNT);
    values.push({ asOf: v.asOf, cents: cents.toString() });
  }
  values.sort((a, b) => (a.asOf < b.asOf ? -1 : 1));
  if (values.some((v, i) => v.asOf === values[i - 1]?.asOf)) {
    return fail("Each date can only have one value.");
  }
  return {
    ok: true,
    details: { kind: group as BalanceKind, name, category, note, values },
  };
}

// ── Net worth ───────────────────────────────────────────────────────────────

/** The line's most recent value on a day, or null before its first one. */
export function valueOn(line: BalanceDetails, day: string): Valuation | null {
  return line.values.findLast((v) => v.asOf <= day) ?? null;
}

export function latestValue(line: BalanceDetails): Valuation {
  return line.values[line.values.length - 1]!;
}

export type NetWorth = { assets: bigint; liabilities: bigint; net: bigint };

/**
 * Net worth on a day: for every line, its most recent value on or before that
 * day, assets less liabilities. A value stands until a newer one replaces it,
 * and a line counts for nothing before its first date.
 */
export function netWorthOn(lines: BalanceDetails[], day: string): NetWorth {
  const total = (kind: BalanceKind) =>
    sumCents(
      lines
        .filter((l) => l.kind === kind)
        .map((l) => BigInt(valueOn(l, day)?.cents ?? 0)),
    );
  const assets = total("asset");
  const liabilities = total("liability");
  return { assets, liabilities, net: assets - liabilities };
}

/** Net worth on every day that some value is dated, oldest first. */
export function netWorthSeries(
  lines: BalanceDetails[],
): (NetWorth & { day: string })[] {
  const days = [...new Set(lines.flatMap((l) => l.values.map((v) => v.asOf)))].sort();
  return days.map((day) => ({ day, ...netWorthOn(lines, day) }));
}

/** Net worth from every line's latest value, and how old those values are. */
export function currentNetWorth(
  lines: BalanceDetails[],
): (NetWorth & { oldest: string; newest: string }) | null {
  // A line that is now at zero (sold, paid off) has nothing left to go stale.
  const latest = lines.map(latestValue);
  const days = latest.map((v) => v.asOf).sort();
  if (days.length === 0) return null;
  const live = latest.filter((v) => v.cents !== "0").map((v) => v.asOf).sort();
  const newest = days[days.length - 1]!;
  return { ...netWorthOn(lines, newest), oldest: live[0] ?? newest, newest };
}

// ── Income and expenses ─────────────────────────────────────────────────────

/** Every year with a line in it, newest first. */
export function yearsOf(lines: FlowDetails[]): string[] {
  return [...new Set(lines.map((l) => periodYear(l.period)))].sort().reverse();
}

/** The sum of a year's lines, whatever part of the year each one covers. */
export function yearTotal(lines: FlowDetails[], year: string): bigint {
  return sumCents(
    lines.filter((l) => periodYear(l.period) === year).map((l) => BigInt(l.cents)),
  );
}

// ── History ─────────────────────────────────────────────────────────────────

function facts(details: BalanceDetails | FlowDetails): Map<string, string> {
  const out = new Map([
    ["Name", details.name],
    ["Category", details.category],
    ["Note", details.note],
  ]);
  if ("values" in details) {
    for (const v of details.values) {
      out.set(`Value on ${formatLongDate(v.asOf)}`, formatMoney(BigInt(v.cents)));
    }
  } else {
    out.set("Covers", periodLabel(details.period));
    out.set("Amount", formatMoney(BigInt(details.cents)));
  }
  return out;
}

/** What one save changed, one item per field. An empty `to` was removed. */
export function changesBetween(
  before: BalanceDetails | FlowDetails,
  after: BalanceDetails | FlowDetails,
): { what: string; from: string; to: string }[] {
  const a = facts(before);
  const b = facts(after);
  return [...new Set([...a.keys(), ...b.keys()])]
    .map((what) => ({ what, from: a.get(what) ?? "", to: b.get(what) ?? "" }))
    .filter((c) => c.from !== c.to);
}
