// A how-to video's summary, steps, timing tags and equipment (PRD 41 s2):
// their shape and limits, and finding words in a transcript. No server code, so
// the page's form, the server and the checks share it.
//
// The limits match property_videos_guard(), which has the last word.

import type { VideoTimingTag } from "@/lib/db/schema";

export type VideoSteps = {
  summary: string | null;
  steps: string[];
  timing_tags: VideoTimingTag[];
  equipment: string[];
};

/**
 * What a reviewer is shown beside a draft. `quote` is always the transcript's
 * own words, so the database can drop a note once those words are gone.
 */
export type ReviewNote =
  | { kind: "step"; step: string; quote: string }
  | { kind: WarningKind; quote: string };
export type WarningKind = "code" | "address" | "instructions";

/** The database has the same limit. */
export const TRANSCRIPT_MAX = 200_000;
export const SUMMARY_MAX = 1000;
export const STEP_MAX = 500;
export const STEPS_MAX = 40;
export const EQUIPMENT_MAX = 20;
export const EQUIPMENT_NAME_MAX = 60;

export const TIMING_LABELS: Record<VideoTimingTag, string> = {
  arrival: "When you arrive",
  departure: "Before you leave",
  "seasonal-open": "Opening for the season",
  "seasonal-close": "Closing for the season",
  "as-needed": "As needed",
  safety: "Safety",
};
export const TIMING_TAGS = Object.keys(TIMING_LABELS) as VideoTimingTag[];

export function isTimingTag(v: unknown): v is VideoTimingTag {
  return typeof v === "string" && v in TIMING_LABELS;
}

/** On one line, with single spaces. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What a person typed, tidied, or what's wrong with it. */
export function tidySteps(raw: {
  summary: string;
  /** One step per line. A number or bullet in front is dropped. */
  steps: string;
  timingTags: string[];
  /** Separated by commas or lines. */
  equipment: string;
}): { ok: true; steps: VideoSteps } | { ok: false; message: string } {
  const summary = oneLine(raw.summary) || null;
  const steps = raw.steps
    .split(/\r?\n/)
    .map((s) => oneLine(s.replace(/^\s*(?:\d{1,2}[.)]\s+|[-*•]\s+)/, "")))
    .filter(Boolean);
  const equipment = [...new Set(raw.equipment.split(/[,\r\n]/).map(oneLine).filter(Boolean))];
  if (summary && summary.length > SUMMARY_MAX) {
    return { ok: false, message: `Please keep the summary under ${SUMMARY_MAX} characters.` };
  }
  if (steps.length > STEPS_MAX) {
    return { ok: false, message: `Please keep it to ${STEPS_MAX} steps.` };
  }
  const long = steps.findIndex((s) => s.length > STEP_MAX);
  if (long >= 0) {
    return { ok: false, message: `Step ${long + 1} is too long. Please split it, or keep it under ${STEP_MAX} characters.` };
  }
  if (equipment.length > EQUIPMENT_MAX || equipment.some((e) => e.length > EQUIPMENT_NAME_MAX)) {
    return { ok: false, message: `Please list up to ${EQUIPMENT_MAX} pieces of equipment, each under ${EQUIPMENT_NAME_MAX} characters.` };
  }
  return {
    ok: true,
    steps: { summary, steps, timing_tags: TIMING_TAGS.filter((t) => raw.timingTags.includes(t)), equipment },
  };
}

// ---------------------------------------------------------------------------
// Words in a transcript
// ---------------------------------------------------------------------------

type Word = { word: string; from: number; to: number };

/** Caption times (0:32, 00:01:02,500) and the arrows between them. */
const NOT_SPOKEN = /^[[(]?\d{1,2}(?::\d{2}){1,2}(?:[.,]\d{1,3})?[\])]?$|^-->$/;

function wordsOf(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    if (NOT_SPOKEN.test(m[0])) continue;
    // "half-inch" is two words; "don't" is one.
    for (const w of m[0].matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu)) {
      const from = m.index + w.index;
      out.push({ word: w[0].toLowerCase().replace(/['’]/g, ""), from, to: from + w[0].length });
    }
  }
  return out;
}

/** The transcript's own text where these words are said in a row, or null. */
export function findInTranscript(quote: string, transcript: string): string | null {
  const wanted = wordsOf(quote).map((w) => w.word);
  if (wanted.length === 0) return null;
  const said = wordsOf(transcript);
  for (let i = 0; i + wanted.length <= said.length; i++) {
    let j = 0;
    while (j < wanted.length && said[i + j].word === wanted[j]) j++;
    if (j === wanted.length) return transcript.slice(said[i].from, said[i + j - 1].to);
  }
  return null;
}

const DIGIT_WORDS = "zero|oh|one|two|three|four|five|six|seven|eight|nine";
const CODE = new RegExp(
  String.raw`\b(?:code|combination|combo|passcode|password|pin|keypad|lock\s?box|alarm)\b(?:[^.!?]|\.(?=\S)){0,80}?(?:\b\d(?:[\s-]?\d){2,7}\b|\b(?:${DIGIT_WORDS})(?:[\s,-]+(?:${DIGIT_WORDS})){2,7}\b)`,
  "gi",
);
const ADDRESS =
  /\b\d{1,5}\s+(?:(?!(?:the|a|an|of|down|up|to|on|off|and|or|in|by)\s)[\p{L}'’]+\s+){1,3}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|court|ct|boulevard|blvd|circle|terrace|highway|route)\b/giu;

/**
 * Codes and addresses that can be recognized by their shape. Run on whatever is
 * about to be approved, whether or not Claude noticed them.
 */
export function spokenSecrets(text: string): { kind: "code" | "address"; quote: string }[] {
  const find = (kind: "code" | "address", re: RegExp) => {
    const out: { kind: "code" | "address"; quote: string }[] = [];
    for (const m of text.matchAll(re)) {
      out.push({ kind, quote: m[0] });
      if (out.length === WARNINGS_MAX) break;
    }
    return out;
  };
  return [...find("code", CODE), ...find("address", ADDRESS)];
}

/** Plenty to show that something's wrong, and few enough to compare quickly. */
const WARNINGS_MAX = 50;

/** Everything to warn a reviewer about, once each. */
export function warningsFor(
  transcript: string | null,
  content: VideoSteps,
  notes: ReviewNote[],
): { kind: WarningKind; quote: string }[] {
  const written = [content.summary ?? "", ...content.steps, ...content.equipment].join("\n");
  const all = [
    ...notes.flatMap((n) => (n.kind === "step" ? [] : [{ kind: n.kind, quote: n.quote }])).slice(0, WARNINGS_MAX),
    ...spokenSecrets(transcript ?? ""),
    ...spokenSecrets(written),
  ];
  const kept: { kind: WarningKind; quote: string; folded: string }[] = [];
  for (const w of all) {
    if (kept.length === WARNINGS_MAX) break;
    const quote = oneLine(w.quote);
    const folded = quote.toLowerCase();
    if (!kept.some((k) => k.kind === w.kind && (k.folded.includes(folded) || folded.includes(k.folded)))) {
      kept.push({ kind: w.kind, quote, folded });
    }
  }
  return kept.map(({ kind, quote }) => ({ kind, quote }));
}

/** review_notes as stored, trusting nothing about its shape. */
export function readNotes(raw: unknown): ReviewNote[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((n): ReviewNote[] => {
    if (!n || typeof n.quote !== "string") return [];
    if (n.kind === "step") return typeof n.step === "string" ? [{ kind: "step", step: n.step, quote: n.quote }] : [];
    return n.kind === "code" || n.kind === "address" || n.kind === "instructions" ? [{ kind: n.kind, quote: n.quote }] : [];
  });
}
