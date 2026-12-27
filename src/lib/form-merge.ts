// Saving a form that may have been open while the page changed (PRD 43 s2b).
//
// Each form sends what it opened with, as JSON in one hidden field, beside what
// is in the boxes now. The server saves only what the person changed. If
// something they changed was also changed by someone else since, nothing is
// saved, and the form says so and keeps what they typed.

/** The hidden field that carries what the form opened with. */
export const OPENED_WITH = "opened_with";

export const OPENED_WITH_MISSING =
  "This page is out of date, so nothing was saved. Copy anything you've typed, reload the page, then try again.";

/** Text in a box that takes several lines. Browsers send line breaks their own way. */
export const sameText = (v: unknown) =>
  typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() || null : null;

/** Text in a one-line box, which drops line breaks. */
export const sameLine = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\r\n]/g, "").trim() || null : null;

/** What the form opened with, or null if it didn't say. */
export function readOpenedWith(formData: FormData): Record<string, unknown> | null {
  const raw = formData.get(OPENED_WITH);
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The fields the person changed. `typed` holds only what the form has; `same`
 * puts a field's value in one form, so two ways of writing it compare equal.
 */
export function changedFields<K extends string>(
  typed: Partial<Record<K, unknown>>,
  opened: Record<string, unknown>,
  same: Record<K, (v: unknown) => unknown>,
): K[] {
  return (Object.keys(typed) as K[]).filter((k) => differ(same[k], typed[k], opened[k]));
}

export function differ(same: (v: unknown) => unknown, a: unknown, b: unknown): boolean {
  return JSON.stringify(same(a) ?? null) !== JSON.stringify(same(b) ?? null);
}

/** What the form says when someone else got there first. */
export function changedMeanwhile(labels: string[]): string {
  const list =
    labels.length > 1
      ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`
      : labels[0];
  return `${list} changed while you had this page open, so nothing was saved. What you typed is still here. Copy it, reload the page, then make your change again.`;
}
