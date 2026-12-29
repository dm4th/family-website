"use client";

import { useState } from "react";

import {
  BriefingPanel,
  PanelDescription,
  PanelHeader,
  PanelTitle,
  StatLine,
  StatRow,
} from "@/components/shell";
import { formatMoney, formatMoneyShort } from "@/lib/personal-finance/money";
import {
  CATEGORIES,
  periodLabel,
  periodYear,
  yearTotal,
  yearsOf,
  type FlowLine,
} from "@/lib/personal-finance/statements";
import { AddFlowLine, EditFlowLine } from "./flow-editor";
import { LineList, LineRow, LineTotal } from "./line-list";
import { Field, SELECT_CLASS } from "./line-sheet";

const GROUPS = {
  income: { title: "Income", total: "Total income" },
  expenses: { title: "Expenses", total: "Total expenses" },
} as const;

/** A section that isn't shared with the reader is null, and isn't mentioned. */
export function FlowRegister({
  income,
  expenses,
  readOnly,
}: {
  income: FlowLine[] | null;
  expenses: FlowLine[] | null;
  readOnly: boolean;
}) {
  const years = yearsOf([...(income ?? []), ...(expenses ?? [])]);
  const [chosen, setChosen] = useState<string | null>(null);
  const year = chosen && years.includes(chosen) ? chosen : (years[0] ?? null);

  return (
    <>
      {year && (
        <BriefingPanel>
          <PanelHeader>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <PanelTitle>{year} at a Glance</PanelTitle>
              {years.length > 1 && (
                <div className="w-36">
                  <Field label="Year">
                    {(id) => (
                      <select
                        id={id}
                        className={SELECT_CLASS}
                        value={year}
                        onChange={(e) => setChosen(e.target.value)}
                      >
                        {years.map((y) => (
                          <option key={y}>{y}</option>
                        ))}
                      </select>
                    )}
                  </Field>
                </div>
              )}
            </div>
          </PanelHeader>
          <StatRow>
            {income && (
              <StatLine label="Income" value={formatMoneyShort(yearTotal(income, year))} />
            )}
            {expenses && (
              <StatLine
                label="Expenses"
                value={formatMoneyShort(yearTotal(expenses, year))}
              />
            )}
            {income && expenses && (
              <StatLine
                label="Income less expenses"
                value={formatMoneyShort(yearTotal(income, year) - yearTotal(expenses, year))}
              />
            )}
          </StatRow>
          <p className="mt-6 max-w-prose text-base leading-relaxed text-foreground-muted">
            These add up every line recorded for {year}, whichever part of the
            year it covers.
            {!readOnly &&
              " For any one thing, enter either the whole year or its months and quarters, not both, or it counts twice."}
          </p>
        </BriefingPanel>
      )}
      {(["income", "expenses"] as const).map((section) => {
        const all = section === "income" ? income : expenses;
        if (!all) return null;
        const order = CATEGORIES[section];
        const lines = all
          .filter((l) => year !== null && periodYear(l.period) === year)
          .sort(
            (a, b) =>
              order.indexOf(a.category) - order.indexOf(b.category) ||
              a.name.localeCompare(b.name) ||
              a.period.localeCompare(b.period),
          );
        return (
          <BriefingPanel key={section}>
            <PanelHeader>
              <PanelTitle>{GROUPS[section].title}</PanelTitle>
              {year && <PanelDescription>For {year}.</PanelDescription>}
            </PanelHeader>
            {lines.length === 0 ? (
              <p className="text-base text-foreground-subtle">Nothing listed yet.</p>
            ) : (
              <>
                <LineList>
                  {lines.map((line) => (
                    <LineRow
                      key={line.id}
                      name={line.name}
                      meta={`${line.category} · ${periodLabel(line.period)}`}
                      note={line.note}
                      amount={formatMoney(BigInt(line.cents))}
                    >
                      {!readOnly && <EditFlowLine section={section} line={line} />}
                    </LineRow>
                  ))}
                </LineList>
                <LineTotal
                  label={GROUPS[section].total}
                  amount={formatMoney(yearTotal(lines, year!))}
                />
              </>
            )}
            {!readOnly && (
              <div className="mt-6">
                <AddFlowLine section={section} year={year} onSaved={setChosen} />
              </div>
            )}
          </BriefingPanel>
        );
      })}
    </>
  );
}
