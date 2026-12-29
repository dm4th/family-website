"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { moneyInputValue } from "@/lib/personal-finance/money";
import {
  CATEGORIES,
  PERIOD_PARTS,
  periodPart,
  periodYear,
  type FlowDraft,
  type FlowLine,
} from "@/lib/personal-finance/statements";
import { LineHistory } from "./line-history";
import {
  AmountInput,
  CommonInputs,
  Field,
  LineForm,
  LineSheet,
  RemoveLine,
  SELECT_CLASS,
} from "./line-sheet";
import { saveStatementLine } from "./statement-actions";

type FlowSection = "income" | "expenses";

export function AddFlowLine({
  section,
  year,
  onSaved,
}: {
  section: FlowSection;
  /** The year on screen, as a starting point. */
  year: string | null;
  /** Called with the year the line was saved to, so it can be shown. */
  onSaved: (year: string) => void;
}) {
  const label = section === "income" ? "Add Income" : "Add an Expense";
  return (
    <LineSheet trigger={<Button variant="outline">{label}</Button>} title={label}>
      {(close) => (
        <FlowForm
          section={section}
          line={null}
          year={year}
          onSaved={(saved) => {
            onSaved(saved);
            close();
          }}
        />
      )}
    </LineSheet>
  );
}

export function EditFlowLine({ section, line }: { section: FlowSection; line: FlowLine }) {
  return (
    <LineSheet
      trigger={
        <Button variant="ghost" size="sm" aria-label={`Edit ${line.name}`}>
          Edit
        </Button>
      }
      title="Edit Line"
    >
      {(close) => (
        <>
          <FlowForm section={section} line={line} year={null} onSaved={close} />
          <div className="flex flex-col items-start gap-5 border-t border-border px-6 pt-6">
            <LineHistory id={line.id} />
            <RemoveLine
              id={line.id}
              name={line.name}
              advice="Its year's total will no longer include it."
              onRemoved={close}
            />
          </div>
        </>
      )}
    </LineSheet>
  );
}

function FlowForm({
  section,
  line,
  year: startYear,
  onSaved,
}: {
  section: FlowSection;
  line: FlowLine | null;
  year: string | null;
  onSaved: (year: string) => void;
}) {
  const [fields, setFields] = useState({
    name: line?.name ?? "",
    category: line?.category ?? "",
    note: line?.note ?? "",
  });
  const [amount, setAmount] = useState(line ? moneyInputValue(BigInt(line.cents)) : "");
  const [year, setYear] = useState(
    line ? periodYear(line.period) : (startYear ?? String(new Date().getFullYear())),
  );
  const [part, setPart] = useState(line ? periodPart(line.period) : "");

  return (
    <LineForm
      onSaved={() => onSaved(year)}
      onSave={() => {
        const draft: FlowDraft = {
          name: fields.name,
          category: fields.category,
          note: fields.note,
          period: part ? `${year}-${part}` : year,
          amount,
        };
        return saveStatementLine(
          section,
          line && { id: line.id, version: line.version },
          draft,
        );
      }}
    >
      <CommonInputs value={fields} onChange={setFields} categories={CATEGORIES[section]}>
        <Field label="Amount in dollars">
          {(id) => (
            <AmountInput id={id} value={amount} onChange={(e) => setAmount(e.target.value)} />
          )}
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Year">
            {(id) => (
              <Input
                id={id}
                inputMode="numeric"
                pattern="(19|20)[0-9]{2}"
                title="A year, like 2026"
                maxLength={4}
                required
                value={year}
                onChange={(e) => setYear(e.target.value)}
              />
            )}
          </Field>
          <Field label="Covers">
            {(id) => (
              <select
                id={id}
                className={SELECT_CLASS}
                value={part}
                onChange={(e) => setPart(e.target.value)}
              >
                {PERIOD_PARTS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      </CommonInputs>
    </LineForm>
  );
}
