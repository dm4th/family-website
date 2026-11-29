"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FormStatus } from "@/components/form-status";

/** A read-only token box with a Copy button (the token is never re-shown). */
export function CopyTokenField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <textarea
        readOnly
        value={value}
        rows={3}
        aria-label="Refresh token"
        onFocus={(e) => e.currentTarget.select()}
        className="w-full rounded-md border border-input bg-surface-sunken px-3 py-2 font-mono text-xs text-foreground"
      />
      <div>
        <Button
          type="button"
          size="sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopied(true);
            } catch {
              setCopied(false);
            }
          }}
        >
          Copy Token
        </Button>
      </div>
      <FormStatus tone="success">{copied ? "Copied." : null}</FormStatus>
    </div>
  );
}
