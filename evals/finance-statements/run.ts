// Checks for statement arithmetic and input rules (PRD 42 slice 2). Made-up
// figures. No network, no database.
//   npx tsx evals/finance-statements/run.ts

import {
  MAX_CENTS,
  formatMoney,
  formatMoneyShort,
  moneyInputValue,
  parseMoney,
  sumCents,
} from "../../src/lib/personal-finance/money";
import {
  changesBetween,
  checkDraft,
  currentNetWorth,
  isDay,
  isPeriod,
  latestDay,
  netWorthOn,
  netWorthSeries,
  periodDays,
  periodLabel,
  readBalance,
  readFlow,
  yearTotal,
  yearsOf,
  type BalanceDetails,
  type FlowDetails,
} from "../../src/lib/personal-finance/statements";

let failed = 0;
function check(label: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
}
const c = (n: number | string) => BigInt(n);

// ── money
for (const [text, cents] of [
  ["0", 0], ["1250000", 125000000], ["$1,250,000.50", 125000050], ["82.5", 8250],
  [" 0.07 ", 7], ["999,999,999,999.99", "99999999999999"],
] as const) {
  check(`reads "${text}"`, parseMoney(text) === c(cents));
}
for (const text of [
  "", "-5", "1,25", "1.250,00", "12,34,567", "1.234", "1e6", "five", "$", ".5", "1 000",
  "1,000,000,000,000", "٣", "0x10", "Infinity",
]) {
  check(`refuses "${text}"`, parseMoney(text) === null);
}
check("0.10 + 0.20 is exactly 0.30", sumCents([parseMoney("0.10")!, parseMoney("0.20")!]) === c(30));
const large = Array<bigint>(500).fill(MAX_CENTS);
check("500 of the largest amount add up exactly",
  formatMoney(sumCents(large)) === "$499,999,999,999,995.00");
check("prints cents and grouping", formatMoney(c(123456789)) === "$1,234,567.89" && formatMoney(c(5)) === "$0.05");
check("prints a loss", formatMoney(c(-123456)) === "-$1,234.56" && formatMoneyShort(c(-100000)) === "-$1,000");
check("short form keeps cents only when there are some", formatMoneyShort(c(150000)) === "$1,500" && formatMoneyShort(c(150001)) === "$1,500.01");
check("an amount survives being edited", [0, 7, 8250, 125000050].every((n) => parseMoney(moneyInputValue(c(n))) === c(n)));

// ── dates and periods
check("real days only", isDay("2024-02-29") && !isDay("2026-02-29") && !isDay("2026-13-01") && !isDay("2026-1-1") && !isDay("0026-01-01") && !isDay("2026-01-01T00:00"));
check("periods", ["2026", "2026-Q4", "2026-12"].every(isPeriod) && !["26", "2026-Q5", "2026-13", "2026-00", "1899", "2026-"].some(isPeriod));
check("period labels", periodLabel("2026") === "2026" && periodLabel("2026-Q1") === "January to March 2026" && periodLabel("2026-09") === "September 2026");
check("period days", JSON.stringify([periodDays("2024-02"), periodDays("2026-Q2"), periodDays("2026")]) ===
  '[{"start":"2024-02-01","end":"2024-02-29"},{"start":"2026-04-01","end":"2026-06-30"},{"start":"2026-01-01","end":"2026-12-31"}]');

// ── net worth
const line = (kind: "asset" | "liability", ...values: [string, string][]): BalanceDetails => ({
  kind, name: "x", category: "Other", note: "",
  values: values.map(([asOf, cents]) => ({ asOf, cents })),
});
const lines = [
  line("asset", ["2025-01-01", "100000"], ["2025-06-01", "120000"]),
  line("liability", ["2025-03-01", "50000"], ["2025-09-01", "0"]),
  line("asset", ["2025-06-01", "30"]),
];
check("no lines, no net worth", currentNetWorth([]) === null && netWorthSeries([]).length === 0);
check("before any value, nothing counts", netWorthOn(lines, "2024-12-31").net === c(0));
check("a value stands until a newer one", netWorthOn(lines, "2025-05-31").net === c(50000));
check("a value counts on its own day", netWorthOn(lines, "2025-06-01").net === c(70030));
check("one point per date, oldest first", JSON.stringify(netWorthSeries(lines).map((p) => [p.day, String(p.net)])) ===
  '[["2025-01-01","100000"],["2025-03-01","50000"],["2025-06-01","70030"],["2025-09-01","120030"]]');
const now = currentNetWorth(lines)!;
check("today uses each line's latest value", now.net === c(120030) && now.assets === c(120030) && now.liabilities === c(0));
check("and says how old they are, ignoring what's paid off", now.oldest === "2025-06-01" && now.newest === "2025-09-01");
check("owing more than you own is negative", currentNetWorth([line("liability", ["2025-01-01", "1"])])!.net === c(-1));

// ── income and expenses
const flow = (period: string, cents: string): FlowDetails => ({ name: "x", category: "Other", note: "", period, cents });
const flows = [flow("2025", "1000"), flow("2025-Q1", "10"), flow("2025-12", "1"), flow("2026-01", "5")];
check("a year adds its lines and no other year's", yearTotal(flows, "2025") === c(1011) && yearTotal(flows, "2026") === c(5));
check("years run newest first", yearsOf(flows).join() === "2026,2025");

// ── what may be saved
const balance = { kind: "asset", name: " Cabin ", category: "Real estate", note: "", values: [{ asOf: "2026-02-01", amount: "2" }, { asOf: "2026-01-01", amount: "$1.50" }] };
const good = checkDraft("balance_sheet", balance);
check("a good line is trimmed, sorted and exact", good.ok && JSON.stringify(good.details) ===
  '{"kind":"asset","name":"Cabin","category":"Real estate","note":"","values":[{"asOf":"2026-01-01","cents":"150"},{"asOf":"2026-02-01","cents":"200"}]}');
check("and reads back", good.ok && readBalance(good.details) !== null);
const flowDraft = { name: "Rent", category: "Housing", note: "", period: "2026-01", amount: "10" };
check("a good expense", checkDraft("expenses", flowDraft).ok);
for (const [what, section, draft] of [
  ["no name", "expenses", { ...flowDraft, name: "  " }],
  ["a long name", "expenses", { ...flowDraft, name: "x".repeat(121) }],
  ["a long note", "expenses", { ...flowDraft, note: "x".repeat(1001) }],
  ["another section's category", "income", flowDraft],
  ["a bad period", "expenses", { ...flowDraft, period: "2026-13" }],
  ["a bad amount", "expenses", { ...flowDraft, amount: "1.250,00" }],
  ["a number for an amount", "expenses", { ...flowDraft, amount: 10 }],
  ["neither owned nor owed", "balance_sheet", { ...balance, kind: "both" }],
  ["no values", "balance_sheet", { ...balance, values: [] }],
  ["two values on a day", "balance_sheet", { ...balance, values: [balance.values[0], balance.values[0]] }],
  ["a future date", "balance_sheet", { ...balance, values: [{ asOf: "2999-01-01", amount: "1" }] }],
  ["a missing date", "balance_sheet", { ...balance, values: [{ asOf: "", amount: "1" }] }],
  ["too many values", "balance_sheet", { ...balance, values: Array(201).fill(balance.values[0]) }],
  ["nothing at all", "income", null],
] as const) {
  check(`refuses ${what}`, !checkDraft(section, draft).ok);
}
const secret = "Zebra 98765.4321";
const refused = checkDraft("expenses", { ...flowDraft, name: secret, amount: secret });
check("a refusal never repeats what was typed", !refused.ok && !/Zebra|98765/.test(refused.message));
check("today is allowed everywhere on Earth", latestDay(new Date("2026-06-01T11:00:00Z")) === "2026-06-02");

// ── what counts as a stored line
check("a damaged stored line is not half-counted", [
  { ...(good.ok && good.details), kind: "gift" },
  { ...(good.ok && good.details), values: [] },
  { ...(good.ok && good.details), values: [{ asOf: "2026-02-01", cents: "1" }, { asOf: "2026-01-01", cents: "1" }] },
  { ...(good.ok && good.details), values: [{ asOf: "2026-02-01", cents: "1.5" }] },
  null, "x",
].every((v) => readBalance(v) === null) && readFlow({ ...flowDraft, cents: "-1" }) === null && readFlow({ ...flowDraft, cents: "100" }) !== null);

// ── history
check("history names each change", good.ok && JSON.stringify(changesBetween(good.details, {
  ...(good.details as BalanceDetails), name: "Lake cabin", values: [{ asOf: "2026-01-01", cents: "175" }],
})) === '[{"what":"Name","from":"Cabin","to":"Lake cabin"},{"what":"Value on January 1, 2026","from":"$1.50","to":"$1.75"},{"what":"Value on February 1, 2026","from":"$2.00","to":""}]');

console.log(failed ? `\n${failed} FAILED` : "\nGATE: pass");
process.exit(failed ? 1 : 0);
