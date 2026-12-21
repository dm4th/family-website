"use client";

import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The Advisory drop zone: drag files in, or choose them. Built for the trust
 * vault (PRD 40) and shared with My Finances (PRD 42). It only collects files;
 * the caller decides what happens to them.
 *
 * The full version leads with its own eyebrow and title. `compact` drops both,
 * for a zone that sits under a heading of its own.
 */
export function DocumentDropZone({
  eyebrow,
  title,
  description,
  formats,
  accept,
  disabled,
  compact = false,
  onFiles,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  formats?: string;
  accept: string;
  disabled: boolean;
  compact?: boolean;
  onFiles: (files: File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  return (
    <div
      className={cn(
        "relative flex flex-col items-center gap-3 rounded-sm border border-dashed text-center transition-colors",
        compact ? "px-4 py-5" : "px-6 py-10",
        isDragging
          ? "border-accent-advisory bg-accent-advisory-soft/60"
          : "border-accent-advisory/40 bg-surface/60 hover:border-accent-advisory/70 hover:bg-surface",
      )}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (!disabled && e.dataTransfer.files?.length) {
          onFiles(Array.from(e.dataTransfer.files));
        }
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple
        aria-label={compact ? title : undefined}
        tabIndex={-1}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files?.length) {
            onFiles(Array.from(e.target.files));
            e.target.value = "";
          }
        }}
      />
      {eyebrow && <p className="eyebrow text-accent-advisory">{eyebrow}</p>}
      {!compact && (
        <p className="font-display text-xl text-foreground">{title}</p>
      )}
      {description && (
        <p className="max-w-xs text-sm leading-relaxed text-foreground-muted">
          {description}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        aria-label={compact ? `Choose files for ${title}` : undefined}
        onClick={() => inputRef.current?.click()}
      >
        Choose Files
      </Button>
      {formats && <p className="text-sm text-foreground-subtle">{formats}</p>}
    </div>
  );
}
