import { StatLine, StatRow } from "@/components/shell";
import { formatLongDate } from "@/lib/dates";
import { formatMoney, formatMoneyShort } from "@/lib/personal-finance/money";
import {
  currentNetWorth,
  netWorthSeries,
  type BalanceLine,
} from "@/lib/personal-finance/statements";
import { NetWorthChart } from "./net-worth-chart";

/** Shown wherever a total could be short because a line can't be read. */
export function UnreadableNotice({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <p role="alert" className="border-l-2 border-destructive pl-4 text-base text-foreground">
      {count === 1 ? "1 line can't be unlocked" : `${count} lines can't be unlocked`},
      so the totals here are incomplete. Please tell the family administrator.
    </p>
  );
}

/** Key figures, what they mean, and net worth over time. */
export function NetWorthSummary({
  lines,
  children,
}: {
  lines: BalanceLine[];
  /** Further key figures, in the same row. */
  children?: React.ReactNode;
}) {
  const now = currentNetWorth(lines);
  if (!now) return null;
  const series = netWorthSeries(lines);
  const today = new Date().toISOString().slice(0, 10);
  const dates =
    now.oldest === now.newest
      ? `The values used here are all from ${formatLongDate(now.newest)}.`
      : `The values used here date from ${formatLongDate(now.oldest)} to ${formatLongDate(now.newest)}.`;

  return (
    <div className="flex flex-col gap-6">
      <StatRow>
        <StatLine label="Net worth" value={formatMoneyShort(now.net)} />
        <StatLine label="Owned" value={formatMoneyShort(now.assets)} />
        <StatLine label="Owed" value={formatMoneyShort(now.liabilities)} />
        {children}
      </StatRow>
      <p className="max-w-prose text-base leading-relaxed text-foreground-muted">
        Net worth is what&rsquo;s owned less what&rsquo;s owed, using each
        line&rsquo;s latest value. Lines can have different dates, so this is
        the best picture on record, not a figure for one day. {dates}
      </p>
      {series.length > 1 ? (
        <figure className="flex flex-col gap-3">
          <figcaption className="flex flex-col gap-1">
            <span className="font-display text-xl text-foreground">
              Net Worth Over Time
            </span>
            <span className="max-w-prose text-sm text-foreground-muted">
              On each date, every line counts at its latest value up to then. A
              line counts for nothing before its first date, so adding one makes
              a step.
            </span>
          </figcaption>
          <NetWorthChart
            today={today}
            points={series.map((p) => ({ day: p.day, net: p.net.toString() }))}
          />
          <details className="text-sm text-foreground-muted">
            <summary className="cursor-pointer py-1">See the figures</summary>
            <div className="overflow-x-auto">
              <table className="mt-2 w-full text-right tabular-nums">
                <thead>
                  <tr className="border-b border-border text-foreground-subtle">
                    <th scope="col" className="py-2 pr-4 text-left font-normal">Date</th>
                    <th scope="col" className="py-2 pr-4 font-normal">Owned</th>
                    <th scope="col" className="py-2 pr-4 font-normal">Owed</th>
                    <th scope="col" className="py-2 font-normal">Net worth</th>
                  </tr>
                </thead>
                <tbody>
                  {[...series].reverse().map((p) => (
                    <tr key={p.day} className="border-b border-border">
                      <th scope="row" className="whitespace-nowrap py-2 pr-4 text-left font-normal">
                        {formatLongDate(p.day)}
                      </th>
                      <td className="py-2 pr-4">{formatMoney(p.assets)}</td>
                      <td className="py-2 pr-4">{formatMoney(p.liabilities)}</td>
                      <td className="py-2 text-foreground">{formatMoney(p.net)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </figure>
      ) : (
        <p className="text-sm text-foreground-subtle">
          A chart of net worth over time starts once values are on two different
          dates.
        </p>
      )}
    </div>
  );
}
