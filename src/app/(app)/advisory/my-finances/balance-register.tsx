"use client";

import {
  BriefingPanel,
  PanelDescription,
  PanelHeader,
  PanelTitle,
} from "@/components/shell";
import { formatLongDate } from "@/lib/dates";
import { formatMoney, sumCents } from "@/lib/personal-finance/money";
import {
  CATEGORIES,
  latestValue,
  type BalanceKind,
  type BalanceLine,
} from "@/lib/personal-finance/statements";
import { AddBalanceLine, EditBalanceLine, UpdateValue } from "./balance-editor";
import { LineList, LineRow, LineTotal } from "./line-list";

const GROUPS: {
  kind: BalanceKind;
  title: string;
  description: string;
  empty: string;
  total: string;
  closed: string;
}[] = [
  {
    kind: "asset",
    title: "What's Owned",
    description: "Homes, accounts, investments and anything else of value.",
    empty: "Nothing listed yet.",
    total: "Total owned",
    closed: "Sold or closed",
  },
  {
    kind: "liability",
    title: "What's Owed",
    description: "Mortgages, loans, cards and taxes due.",
    empty: "Nothing listed yet.",
    total: "Total owed",
    closed: "Paid off",
  },
];

/** Fixed category order, then by name. */
function sorted(lines: BalanceLine[], kind: BalanceKind): BalanceLine[] {
  const order = CATEGORIES[kind];
  return lines
    .filter((l) => l.kind === kind)
    .sort(
      (a, b) =>
        order.indexOf(a.category) - order.indexOf(b.category) ||
        a.name.localeCompare(b.name),
    );
}

export function BalanceRegister({
  lines,
  readOnly,
}: {
  lines: BalanceLine[];
  readOnly: boolean;
}) {
  return GROUPS.map((group) => {
    const mine = sorted(lines, group.kind);
    const open = mine.filter((l) => latestValue(l).cents !== "0");
    const closed = mine.filter((l) => latestValue(l).cents === "0");
    const row = (line: BalanceLine) => {
      const value = latestValue(line);
      return (
        <LineRow
          key={line.id}
          name={line.name}
          meta={`${line.category} · as of ${formatLongDate(value.asOf)}`}
          note={line.note}
          amount={formatMoney(BigInt(value.cents))}
        >
          {!readOnly && (
            <>
              <UpdateValue line={line} />
              <EditBalanceLine line={line} />
            </>
          )}
        </LineRow>
      );
    };
    return (
      <BriefingPanel key={group.kind}>
        <PanelHeader>
          <PanelTitle>{group.title}</PanelTitle>
          <PanelDescription>
            {group.description}
            {!readOnly &&
              group.kind === "asset" &&
              " When you sell something, update its value to 0 so earlier years stay right."}
            {!readOnly &&
              group.kind === "liability" &&
              " When you pay something off, update its value to 0."}
          </PanelDescription>
        </PanelHeader>
        {open.length === 0 ? (
          <p className="text-base text-foreground-subtle">{group.empty}</p>
        ) : (
          <>
            <LineList>{open.map(row)}</LineList>
            <LineTotal
              label={group.total}
              amount={formatMoney(sumCents(open.map((l) => BigInt(latestValue(l).cents))))}
            />
          </>
        )}
        {closed.length > 0 && (
          <details className="mt-4 text-sm text-foreground-muted">
            <summary className="cursor-pointer py-1">
              {group.closed} ({closed.length})
            </summary>
            <LineList>{closed.map(row)}</LineList>
          </details>
        )}
        {!readOnly && (
          <div className="mt-6">
            <AddBalanceLine kind={group.kind} />
          </div>
        )}
      </BriefingPanel>
    );
  });
}
