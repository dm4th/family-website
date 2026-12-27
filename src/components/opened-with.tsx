"use client";

import { startTransition, useState, type FormEvent } from "react";

import { OPENED_WITH } from "@/lib/form-merge";

/** Carries what the form opened with. See `@/lib/form-merge`. */
export function OpenedWith({ values }: { values: Record<string, unknown> }) {
  return <input type="hidden" name={OPENED_WITH} value={JSON.stringify(values)} />;
}

/**
 * Props for a <form> that keeps what's typed when a save is refused. React
 * empties a form's boxes back to their defaults after its `action` runs, even
 * when the answer is an error; submitting by hand doesn't. `autoComplete` is off
 * so a browser can't put old text back into a page that has reloaded.
 */
export function keepTyped(formAction: (data: FormData) => void) {
  return {
    action: formAction,
    autoComplete: "off",
    onSubmit(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      startTransition(() => formAction(data));
    },
  };
}

/**
 * What the form is editing: the values it opened with, then after each save the
 * values that save left. Use `version` as the key of the fields, so they and
 * what they opened with always move together. Newer props are ignored: the boxes
 * wouldn't show them, so the form mustn't claim it opened with them.
 */
export function useOpened<T>(initial: T, saved: T | null) {
  const [opened, setOpened] = useState({ values: initial, saved: null as T | null, version: 0 });
  if (saved && saved !== opened.saved) {
    setOpened({ values: saved, saved, version: opened.version + 1 });
  }
  return opened;
}
