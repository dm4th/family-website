// Exact US dollar amounts (PRD 42). Browser-safe.
//
// An amount is a whole number of cents in a bigint, and is stored as its
// digits ("125000050"). Nothing is added, subtracted or printed as a
// floating-point number. The chart alone turns amounts into numbers, to place
// points on the screen.

const ZERO = BigInt(0);
const HUNDRED = BigInt(100);

/** $999,999,999,999.99 */
export const MAX_CENTS = BigInt("99999999999999");

/**
 * Read what someone typed: "1250000", "$1,250,000" or "1,250,000.50". Null for
 * anything unclear, "1,25" and "1.250,00" included, rather than a guess.
 */
export function parseMoney(text: string): bigint | null {
  const match =
    /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  const cents =
    BigInt(match[1]!.replaceAll(",", "")) * HUNDRED +
    BigInt((match[2] ?? "").padEnd(2, "0"));
  return cents <= MAX_CENTS ? cents : null;
}

function split(cents: bigint) {
  const size = cents < ZERO ? -cents : cents;
  return {
    sign: cents < ZERO ? "-" : "",
    dollars: (size / HUNDRED).toString().replace(/\B(?=(\d{3})+$)/g, ","),
    rest: (size % HUNDRED).toString().padStart(2, "0"),
  };
}

/** "$1,250,000.50", always with cents. */
export function formatMoney(cents: bigint): string {
  const { sign, dollars, rest } = split(cents);
  return `${sign}$${dollars}.${rest}`;
}

/** "$1,250,000", or with cents when there are any. For key figures. */
export function formatMoneyShort(cents: bigint): string {
  const { sign, dollars, rest } = split(cents);
  return `${sign}$${dollars}${rest === "00" ? "" : `.${rest}`}`;
}

/** What an amount field starts with when someone edits it. */
export function moneyInputValue(cents: bigint): string {
  return formatMoneyShort(cents).replace("$", "");
}

export function sumCents(amounts: Iterable<bigint>): bigint {
  let total = ZERO;
  for (const a of amounts) total += a;
  return total;
}
