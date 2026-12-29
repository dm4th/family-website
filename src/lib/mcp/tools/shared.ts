// Small helpers the read tools share (PRD 43 s1b).

import { z } from "zod";

import type { AgentContext, ToolData } from "../registry";
import { ToolRefusal } from "../registry";
import { fetchProperties } from "@/lib/properties";

/** A read's rows, or a throw: a failed read must never look like "nothing". */
export function rows<T>(res: { data: unknown; error: unknown }): T[] {
  if (res.error) throw res.error;
  return (res.data ?? []) as T[];
}

export const READ_ONLY = { readOnlyHint: true, idempotentHint: true } as const;

export type PropertyListRow = {
  id: string;
  slug: string;
  name: string;
  location: string | null;
  status: string;
};

/** The property the caller means, by slug, id or name, if they can see it. */
export async function resolveProperty(
  ctx: AgentContext,
  ref: string,
): Promise<PropertyListRow> {
  const wanted = ref.trim().toLowerCase();
  const all = rows<PropertyListRow>(
    await fetchProperties(ctx.supabase, { includeInactive: true }),
  );
  const match =
    all.find((p) => p.slug === wanted || p.id === wanted) ??
    all.find((p) => p.name.trim().toLowerCase() === wanted);
  if (!match) {
    throw new ToolRefusal(
      "No property by that name is visible to this member. list_properties shows the ones that are.",
    );
  }
  return match;
}

/** A property as a change's answer names it. */
export type PropertyRef = { id: string; slug: string; name: string };

export function onProperty(ctx: AgentContext, p: PropertyRef, page = ""): ToolData {
  return {
    property: { slug: p.slug, name: p.name },
    page_url: `${ctx.origin}/properties/${p.slug}${page}`,
  };
}

export const propertyRef = z
  .string()
  .min(1)
  .max(200)
  .describe("The property's slug from list_properties, or its name.");

export const searchText = z
  .string()
  .max(200)
  .optional()
  .describe("Words to look for. Every word must appear. Leave out to list everything.");

export function limitArg(standard: number, max: number) {
  return z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(standard)
    .describe(`How many to return, up to ${max}.`);
}

export const offsetArg = z
  .number()
  .int()
  .min(0)
  .max(10_000)
  .default(0)
  .describe("How many to skip, for the next page.");

/** Lowercase, accents folded, so "Jose" finds "José". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Does the text hold every word of the query? An empty query matches all. */
export function matches(
  query: string | undefined,
  ...fields: (string | null | undefined)[]
): boolean {
  const words = fold(query ?? "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fold(fields.filter(Boolean).join("\n"));
  return words.every((w) => hay.includes(w));
}

/** Words that ask, rather than say what about. */
const ASKING = new Set(
  "a about an and any are at be can could did do does for from get have how i in is it its me my of on or our please should tell that the there this to us was we what when where which who why will with would you your".split(" "),
);

/** "cleaning", "cleans" and "cleaned" all look for "clean". */
function stem(word: string): string {
  if (word.length < 5) return word;
  const cut = word.replace(/(?:ing|ed|es|s)$/, "");
  if (cut.length < 3) return word;
  return cut !== word && /([b-df-hj-km-np-rtv-z])\1$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** What a question is about: "How do I clean the grill?" is clean, grill. */
export function questionWords(query: string | undefined): string[] {
  const all = fold(query ?? "").split(/[^\p{L}\p{N}'’-]+/u).map((w) => w.replace(/^['’-]+|['’-]+$|['’]s$/g, "")).filter(Boolean);
  const about = all.filter((w) => !ASKING.has(w));
  return [...new Set((about.length ? about : all).map(stem))];
}

/** How many of these words (from questionWords) the text has. */
export function countWords(words: string[], ...fields: (string | null | undefined)[]): number {
  const hay = fold(fields.filter(Boolean).join("\n"));
  return words.filter((w) => hay.includes(w)).length;
}

/**
 * The items with every word. If none has, the ones with the most, as long as
 * that's at least half: a question often has a word the answer doesn't.
 */
export function mostMatching<T extends { fields: (string | null | undefined)[] }>(
  words: string[],
  items: T[],
): { found: T[]; partial: boolean } {
  if (words.length === 0) return { found: items, partial: false };
  const scored = items.map((item) => ({ item, n: countWords(words, ...item.fields) }));
  const best = Math.max(0, ...scored.map((s) => s.n));
  if (best < words.length / 2 || best === 0) return { found: [], partial: false };
  return { found: scored.filter((s) => s.n === best).map((s) => s.item), partial: best < words.length };
}

/** One page of a result list, saying how much there is in all. */
export function page<T>(items: T[], args: { limit: number; offset: number }) {
  const results = items.slice(args.offset, args.offset + args.limit);
  return {
    total: items.length,
    offset: args.offset,
    has_more: args.offset + results.length < items.length,
    results,
  };
}

export function clip(text: string | null, max: number) {
  if (!text) return { text: null, truncated: false };
  return text.length > max
    ? { text: `${text.slice(0, max).trimEnd()}…`, truncated: true }
    : { text, truncated: false };
}
