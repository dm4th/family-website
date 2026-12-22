"use client";

import { useState } from "react";

import { DocumentDropZone } from "@/components/document-drop-zone";
import {
  FINANCE_ACCEPT,
  financeSectionLabel,
  type FinanceSection,
} from "@/lib/personal-finance/shared";
import { uploadFinanceFile } from "./finance-files";

type Outcome = { name: string; ok: boolean; message?: string };
type Status =
  | { phase: "idle" }
  | { phase: "uploading"; current: number; total: number }
  | { phase: "done"; outcomes: Outcome[] };

/** One section's drop zone, with a result for every file. */
export function SectionUpload({ section }: { section: FinanceSection }) {
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const busy = status.phase === "uploading";

  async function upload(files: File[]) {
    if (busy) return;
    const outcomes: Outcome[] = [];
    for (const [i, file] of files.entries()) {
      setStatus({ phase: "uploading", current: i + 1, total: files.length });
      const result = await uploadFinanceFile(file, section);
      outcomes.push({
        name: file.name,
        ok: result.ok,
        message: result.ok ? undefined : result.message,
      });
    }
    setStatus({ phase: "done", outcomes });
  }

  return (
    <div className="flex flex-col gap-3">
      <DocumentDropZone
        compact
        title={financeSectionLabel(section)}
        description="Drag files here"
        accept={FINANCE_ACCEPT}
        disabled={busy}
        onFiles={(files) => void upload(files)}
      />
      <div aria-live="polite" className="flex flex-col gap-1 text-sm">
        {status.phase === "uploading" && (
          <p className="text-foreground-muted">
            Encrypting and adding file {status.current} of {status.total}…
          </p>
        )}
        {status.phase === "done" &&
          status.outcomes.map((o, i) => (
            <p
              key={`${o.name}-${i}`}
              className={
                o.ok
                  ? "break-words text-foreground-muted"
                  : "break-words text-destructive"
              }
            >
              {o.name} · {o.ok ? "added" : o.message}
            </p>
          ))}
      </div>
    </div>
  );
}
