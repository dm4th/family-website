"use client";

import { useId, useState, useTransition } from "react";
import { toast } from "sonner";

import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { MAX_NAME, MAX_NOTE } from "@/lib/personal-finance/statements";
import { removeStatementLine } from "./statement-actions";

export const SELECT_CLASS =
  "h-10 w-full rounded-lg border border-input bg-transparent px-3 text-base text-foreground md:text-sm";

/**
 * A form in a side sheet. The fields mount when it opens, so they always
 * start from the line as it is now.
 */
export function LineSheet({
  trigger,
  title,
  description,
  children,
}: {
  trigger: React.ReactNode;
  title: string;
  description?: string;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent
        className="w-full max-w-md overflow-y-auto pb-8 sm:w-full"
        {...(!description && { "aria-describedby": undefined })}
      >
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          {description && <SheetDescription>{description}</SheetDescription>}
        </SheetHeader>
        {children(() => setOpen(false))}
      </SheetContent>
    </Sheet>
  );
}

/** autoComplete is off so the browser doesn't remember names and figures. */
export function LineForm({
  onSave,
  onSaved,
  children,
}: {
  onSave: () => Promise<{ ok: true } | { ok: false; message: string }>;
  onSaved: () => void;
  children: React.ReactNode;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      autoComplete="off"
      className="flex flex-col gap-5 px-6"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const result = await onSave().catch(() => ({
            ok: false as const,
            message: "We couldn't save that. Please try again.",
          }));
          if (!result.ok) {
            setError(result.message);
            return;
          }
          toast.success("Saved.");
          onSaved();
        });
      }}
    >
      {children}
      <FormStatus tone="error">{error}</FormStatus>
      <div className="flex gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        <SheetClose asChild>
          <Button type="button" variant="ghost" disabled={pending}>
            Cancel
          </Button>
        </SheetClose>
      </div>
    </form>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (id: string) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm text-foreground-muted">
        {label}
      </label>
      {children(id)}
      {hint && <p className="text-sm text-foreground-subtle">{hint}</p>}
    </div>
  );
}

export function AmountInput(props: React.ComponentProps<typeof Input>) {
  return (
    <Input
      inputMode="decimal"
      autoComplete="off"
      placeholder="0.00"
      maxLength={24}
      required
      {...props}
    />
  );
}

export type CommonFields = { name: string; category: string; note: string };

/** Name, category and note: the same for every kind of line. */
export function CommonInputs({
  value,
  onChange,
  categories,
  children,
}: {
  value: CommonFields;
  onChange: (next: CommonFields) => void;
  categories: string[];
  /** The amount, between the category and the note. */
  children: React.ReactNode;
}) {
  return (
    <>
      <Field label="Name">
        {(id) => (
          <Input
            id={id}
            value={value.name}
            maxLength={MAX_NAME}
            required
            onChange={(e) => onChange({ ...value, name: e.target.value })}
          />
        )}
      </Field>
      <Field label="Category">
        {(id) => (
          <select
            id={id}
            value={value.category}
            required
            className={SELECT_CLASS}
            onChange={(e) => onChange({ ...value, category: e.target.value })}
          >
            <option value="">Choose a category…</option>
            {categories.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        )}
      </Field>
      {children}
      <Field
        label="Note (optional)"
        hint="Anyone you share this section with can read it."
      >
        {(id) => (
          <Textarea
            id={id}
            value={value.note}
            maxLength={MAX_NOTE}
            onChange={(e) => onChange({ ...value, note: e.target.value })}
          />
        )}
      </Field>
    </>
  );
}

export function RemoveLine({
  id,
  name,
  advice,
  onRemoved,
}: {
  id: string;
  name: string;
  advice: string;
  onRemoved: () => void;
}) {
  return (
    <ConfirmButton
      triggerVariant="outline"
      triggerClassName="hover:text-destructive"
      title="Remove This Line?"
      description={`"${name}", its history and the keys that unlock it will be destroyed, and nobody can bring them back. ${advice}`}
      confirmLabel="Remove Line"
      pendingLabel="Removing…"
      destructive
      successMessage="Line removed."
      errorTitle="Couldn't remove the line"
      onConfirm={async () => {
        const result = await removeStatementLine(id);
        if (!result.ok) throw new Error(result.message);
        onRemoved();
      }}
    >
      Remove Line
    </ConfirmButton>
  );
}
