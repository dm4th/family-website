"use client";

import { useState, useTransition } from "react";

import { FormStatus } from "@/components/form-status";
import { Button } from "@/components/ui/button";
import { formatLongDate } from "@/lib/dates";
import { changesBetween } from "@/lib/personal-finance/statements";
import { loadLineHistory, type LineVersion } from "./statement-actions";

/** What each save of a line changed. Fetched only when asked for. */
export function LineHistory({ id }: { id: string }) {
  const [versions, setVersions] = useState<LineVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!versions) {
    return (
      <div className="flex flex-col items-start gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              const result = await loadLineHistory(id).catch(() => null);
              if (result?.ok) setVersions(result.versions);
              else setError(result?.message ?? "We couldn't load this line's history.");
            })
          }
        >
          {pending ? "Unlocking…" : "Show History"}
        </Button>
        <FormStatus tone="error">{error}</FormStatus>
      </div>
    );
  }

  return (
    <section aria-label="History" className="flex flex-col gap-3">
      <h3 className="text-base font-medium text-foreground">History</h3>
      <p className="text-sm text-foreground-subtle">Only you can see this.</p>
      <ol className="flex flex-col divide-y divide-border border-y border-border text-sm">
        {versions.map((v, i) => {
          const before = versions[i + 1]?.details;
          return (
            <li key={v.version} className="flex flex-col gap-1 py-3">
              <span className="text-foreground-subtle">{formatLongDate(v.savedAt)}</span>
              {v.version === 1 ? (
                <span className="text-foreground">Added</span>
              ) : !v.details || !before ? (
                <span className="text-foreground-muted">
                  Changed. The details can&rsquo;t be shown.
                </span>
              ) : (
                changesBetween(before, v.details).map((c) => (
                  <span key={c.what} className="break-words text-foreground">
                    <span className="text-foreground-muted">{c.what}: </span>
                    {!c.from
                      ? `${c.to} added`
                      : !c.to
                        ? `${c.from} removed`
                        : `${c.from} changed to ${c.to}`}
                  </span>
                ))
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
