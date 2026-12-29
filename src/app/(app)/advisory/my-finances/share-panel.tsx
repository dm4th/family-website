"use client";

import { useState } from "react";

import { ConfirmButton } from "@/components/confirm-button";
import {
  FINANCE_SECTIONS,
  financeSectionLabel,
  type FinanceSection,
} from "@/lib/personal-finance/shared";
import { addFinanceShare, removeFinanceShare } from "./actions";

type Person = { id: string; name: string };
type Share = { id: string; personName: string; section: FinanceSection | null };

const SELECT_CLASS =
  "h-10 w-full rounded-md border border-input bg-transparent px-3 text-sm text-foreground";

/** Who can view this person's finances, and the only place that changes. */
export function SharePanel({
  shares,
  people,
}: {
  shares: Share[];
  people: Person[];
}) {
  const [personId, setPersonId] = useState("");
  const [what, setWhat] = useState<FinanceSection | "" | "everything">("");
  const person = people.find((p) => p.id === personId);
  const section = what === "everything" ? null : what;
  const whatLabel = section === null ? "everything" : financeSectionLabel(section);

  return (
    <div className="flex flex-col gap-6">
      {shares.length === 0 ? (
        <p className="text-sm text-foreground-subtle">
          Not shared with anyone. Only you can open these.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border border-y border-border">
          {shares.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-3 py-3">
              <span className="min-w-0 text-base text-foreground">
                {s.personName}
                <span className="text-foreground-subtle">
                  {" · "}
                  {financeSectionLabel(s.section)}
                </span>
              </span>
              <ConfirmButton
                triggerAriaLabel={`Stop sharing ${financeSectionLabel(s.section)} with ${s.personName}`}
                triggerClassName="text-foreground-muted hover:text-destructive"
                title="Stop Sharing?"
                description={`${s.personName} will lose access straight away. Files they already opened or saved stay with them.`}
                confirmLabel="Stop Sharing"
                pendingLabel="Removing…"
                successMessage="Access removed."
                errorTitle="Couldn't remove the access"
                onConfirm={async () => {
                  const result = await removeFinanceShare(s.id);
                  if (!result.ok) throw new Error(result.message);
                }}
              >
                Stop Sharing
              </ConfirmButton>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="finance-share-person" className="text-sm text-foreground-muted">
            Share with
          </label>
          <select
            id="finance-share-person"
            value={personId}
            onChange={(e) => setPersonId(e.target.value)}
            className={SELECT_CLASS}
          >
            <option value="">Choose a person…</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="finance-share-what" className="text-sm text-foreground-muted">
            What they can view
          </label>
          <select
            id="finance-share-what"
            value={what}
            onChange={(e) => setWhat(e.target.value as typeof what)}
            className={SELECT_CLASS}
          >
            <option value="">Choose a section…</option>
            {FINANCE_SECTIONS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
            <option value="everything">Everything</option>
          </select>
        </div>
        <div>
          <ConfirmButton
            triggerVariant="outline"
            disabled={!person || !what}
            title={`Share ${whatLabel} with ${person?.name ?? "them"}?`}
            description={
              <>
                They&rsquo;ll be able to view, not change, what&rsquo;s there now
                and anything you add later. That covers files, and statements
                with their notes and past values. Before they can open it, they must
                set up an authenticator app under Sign-In Security. We
                don&rsquo;t email them, so send them a link to this page
                yourself.
              </>
            }
            confirmLabel="Share"
            pendingLabel="Sharing…"
            successMessage="Shared."
            errorTitle="Couldn't share that"
            onConfirm={async () => {
              if (!person || !what) return;
              const result = await addFinanceShare(
                person.id,
                section as FinanceSection | null,
              );
              if (!result.ok) throw new Error(result.message);
              setPersonId("");
              setWhat("");
            }}
          >
            Share…
          </ConfirmButton>
        </div>
      </div>
    </div>
  );
}
