"use client";

import { useRef, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/confirm-button";
import {
  FINANCE_ACCEPT,
  financeOpenMode,
  type FinanceSection,
} from "@/lib/personal-finance/shared";
import { deleteFinanceDocument } from "./actions";
import { openFinanceFile, uploadFinanceFile } from "./finance-files";

/** The file's name, as the way to open it (PRD 29: the obvious thing works). */
export function OpenDocumentName({
  id,
  name,
  mime,
}: {
  id: string;
  name: string;
  mime: string;
}) {
  const [pending, startTransition] = useTransition();
  const inTab = financeOpenMode(mime) === "tab";

  function open() {
    // Opened inside the click, before any await, or Safari blocks it.
    const tab = inTab ? window.open("", "_blank") : null;
    startTransition(async () => {
      const result = await openFinanceFile(id, tab);
      if (!result.ok) {
        toast.error("Couldn't open the document", { description: result.message });
      }
    });
  }

  return (
    <button
      type="button"
      disabled={pending}
      onClick={open}
      title={inTab ? "Open" : "Download"}
      className="max-w-full break-words text-left text-base text-foreground underline-offset-4 hover:text-accent-advisory hover:underline disabled:opacity-60"
    >
      {pending ? "Unlocking…" : name}
    </button>
  );
}

export function ReplaceDocumentButton({
  id,
  name,
  section,
}: {
  id: string;
  name: string;
  section: FinanceSection;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={FINANCE_ACCEPT}
        aria-label={`New version of ${name}`}
        tabIndex={-1}
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          startTransition(async () => {
            const result = await uploadFinanceFile(file, section, id);
            if (result.ok) {
              toast.success("New version added.", {
                description: "The earlier one is kept, and only you can see it.",
              });
            } else {
              toast.error("Couldn't replace the document", {
                description: result.message,
              });
            }
          });
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={pending}
        aria-label={`Replace ${name}`}
        onClick={() => inputRef.current?.click()}
      >
        {pending ? "Replacing…" : "Replace"}
      </Button>
    </>
  );
}

export function DeleteDocumentButton({ id, name }: { id: string; name: string }) {
  return (
    <ConfirmButton
      triggerVariant="ghost"
      triggerSize="sm"
      triggerClassName="text-foreground-muted hover:text-destructive"
      triggerAriaLabel={`Remove ${name}`}
      title="Remove This Document?"
      description={`"${name}" and the key that unlocks it will be destroyed. Nobody can bring it back, so keep your own copy if you still need it.`}
      confirmLabel="Remove Document"
      pendingLabel="Removing…"
      destructive
      successMessage="Document removed."
      errorTitle="Couldn't remove the document"
      onConfirm={async () => {
        const result = await deleteFinanceDocument(id);
        if (!result.ok) throw new Error(result.message);
      }}
    >
      Remove
    </ConfirmButton>
  );
}
