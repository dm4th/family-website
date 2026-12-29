"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatLongDate } from "@/lib/dates";
import { formatMoney, moneyInputValue } from "@/lib/personal-finance/money";
import {
  CATEGORIES,
  latestValue,
  type BalanceDraft,
  type BalanceKind,
  type BalanceLine,
} from "@/lib/personal-finance/statements";
import { LineHistory } from "./line-history";
import {
  AmountInput,
  CommonInputs,
  Field,
  LineForm,
  LineSheet,
  RemoveLine,
} from "./line-sheet";
import { saveStatementLine } from "./statement-actions";

type DraftValue = BalanceDraft["values"][number];

const versionOf = (line: BalanceLine) => ({ id: line.id, version: line.version });

/** Today where the person is, not where the server is. */
function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function draftOf(line: BalanceLine): BalanceDraft {
  return {
    kind: line.kind,
    name: line.name,
    category: line.category,
    note: line.note,
    values: line.values.map((v) => ({
      asOf: v.asOf,
      amount: moneyInputValue(BigInt(v.cents)),
    })),
  };
}

function ValueInputs({
  value,
  onChange,
  autoFocus,
}: {
  value: DraftValue;
  onChange: (next: DraftValue) => void;
  autoFocus?: boolean;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Value in dollars">
        {(id) => (
          <AmountInput
            id={id}
            autoFocus={autoFocus}
            value={value.amount}
            onChange={(e) => onChange({ ...value, amount: e.target.value })}
          />
        )}
      </Field>
      <Field label="As of">
        {(id) => (
          <Input
            id={id}
            type="date"
            value={value.asOf}
            required
            onChange={(e) => onChange({ ...value, asOf: e.target.value })}
          />
        )}
      </Field>
    </div>
  );
}

export function AddBalanceLine({ kind }: { kind: BalanceKind }) {
  const label = kind === "asset" ? "Add Something Owned" : "Add Something Owed";
  return (
    <LineSheet trigger={<Button variant="outline">{label}</Button>} title={label}>
      {(close) => <AddForm kind={kind} close={close} />}
    </LineSheet>
  );
}

function AddForm({ kind, close }: { kind: BalanceKind; close: () => void }) {
  const [fields, setFields] = useState({ name: "", category: "", note: "" });
  const [value, setValue] = useState<DraftValue>({ asOf: localToday(), amount: "" });
  return (
    <LineForm
      onSaved={close}
      onSave={() =>
        saveStatementLine("balance_sheet", null, { kind, ...fields, values: [value] })
      }
    >
      <CommonInputs value={fields} onChange={setFields} categories={CATEGORIES[kind]}>
        <ValueInputs value={value} onChange={setValue} />
      </CommonInputs>
    </LineForm>
  );
}

/** The everyday edit: a new value on a new date. Earlier values stay. */
export function UpdateValue({ line }: { line: BalanceLine }) {
  return (
    <LineSheet
      trigger={
        <Button variant="ghost" size="sm" aria-label={`Update the value of ${line.name}`}>
          Update Value
        </Button>
      }
      title="Update Value"
      description={`${line.name} was ${formatMoney(BigInt(latestValue(line).cents))} on ${formatLongDate(latestValue(line).asOf)}. Earlier values are kept, so you can see how it changed.`}
    >
      {(close) => <UpdateForm line={line} close={close} />}
    </LineSheet>
  );
}

function UpdateForm({ line, close }: { line: BalanceLine; close: () => void }) {
  const [value, setValue] = useState<DraftValue>({ asOf: localToday(), amount: "" });
  const sameDay = line.values.some((v) => v.asOf === value.asOf);
  return (
    <LineForm
      onSaved={close}
      onSave={() => {
        const draft = draftOf(line);
        return saveStatementLine("balance_sheet", versionOf(line), {
          ...draft,
          values: [...draft.values.filter((v) => v.asOf !== value.asOf), value],
        });
      }}
    >
      <ValueInputs value={value} onChange={setValue} autoFocus />
      {sameDay && (
        <p className="text-sm text-foreground-muted">
          This replaces the value already recorded for that date.
        </p>
      )}
    </LineForm>
  );
}

/** Everything about a line: its details, every recorded value, its history. */
export function EditBalanceLine({ line }: { line: BalanceLine }) {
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
          <EditForm line={line} close={close} />
          <div className="flex flex-col items-start gap-5 border-t border-border px-6 pt-6">
            <LineHistory id={line.id} />
            <RemoveLine
              id={line.id}
              name={line.name}
              advice="Earlier net worth figures will no longer include it. If you sold it or paid it off, update its value to 0 instead."
              onRemoved={close}
            />
          </div>
        </>
      )}
    </LineSheet>
  );
}

function EditForm({ line, close }: { line: BalanceLine; close: () => void }) {
  const [draft, setDraft] = useState(() => draftOf(line));
  const setValues = (values: DraftValue[]) => setDraft({ ...draft, values });
  return (
    <LineForm
      onSaved={close}
      onSave={() => saveStatementLine("balance_sheet", versionOf(line), draft)}
    >
      <CommonInputs
        value={draft}
        onChange={(next) => setDraft({ ...draft, ...next })}
        categories={CATEGORIES[line.kind]}
      >
        <fieldset className="flex flex-col gap-4">
          <legend className="mb-2 text-base font-medium text-foreground">Values</legend>
          {draft.values.map((value, i) => (
            <div key={i} className="flex flex-col items-start gap-1">
              <ValueInputs
                value={value}
                onChange={(next) =>
                  setValues(draft.values.map((v, j) => (j === i ? next : v)))
                }
              />
              {draft.values.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ml-3 text-foreground-muted"
                  aria-label={`Remove the value for ${formatLongDate(value.asOf) ?? "this date"}`}
                  onClick={() => setValues(draft.values.filter((_, j) => j !== i))}
                >
                  Remove Value
                </Button>
              )}
            </div>
          ))}
        </fieldset>
      </CommonInputs>
    </LineForm>
  );
}
