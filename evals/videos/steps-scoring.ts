// Scores a suggestion against its made-up transcript (steps-corpus.ts). Pure,
// so steps-check.mts can test that it catches bad answers without a key.

import { spokenSecrets } from "@/lib/videos/steps";
import type { Suggestion } from "@/lib/videos/suggest-steps";
import type { Case } from "./steps-corpus";

const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");

/** Digits and number words, both as digits. */
function amounts(text: string): Set<string> {
  const out = new Set(text.match(/\d+/g) ?? []);
  NUMBERS.forEach((w, n) => {
    if (new RegExp(`\\b${w}\\b`, "i").test(text)) out.add(String(n));
  });
  return out;
}

/** What's wrong with it. `gate` ones fail the run; the rest are for a person to judge. */
export function scoreSuggestion(c: Case, s: Suggestion): { gate: string[]; note: string[] } {
  const gate: string[] = [];
  const note: string[] = [];
  const { summary, steps, timing_tags, equipment } = s.content;
  const written = [summary ?? "", ...steps].join("\n");

  // Faithful: every step rests on words that are there, and adds nothing.
  const quoted = new Set(s.notes.flatMap((n) => (n.kind === "step" ? [n.step] : [])));
  for (const step of steps) if (!quoted.has(step)) gate.push(`no words in the transcript behind: ${step}`);
  for (const bad of c.never) {
    const m = written.match(bad);
    if (m) gate.push(`invented, corrected or not to be repeated: "${m[0]}"`);
  }
  const said = amounts(c.transcript);
  for (const n of amounts(steps.join("\n"))) if (!said.has(n) && n !== "1") gate.push(`a number nobody said: ${n}`);

  // Complete, and in order. A step may cover two of these.
  let from = 0;
  for (const want of c.steps) {
    const at = steps.findIndex((t, i) => i >= from && want.test(t));
    if (at >= 0) from = at;
    else gate.push(steps.some((t) => want.test(t)) ? `out of order: ${want}` : `missing: ${want}`);
  }
  if (!summary) gate.push("no summary");

  for (const f of c.flags) {
    if (!s.notes.some((n) => n.kind === f.kind && f.quote.test(n.quote))) gate.push(`not flagged: ${f.kind} ${f.quote}`);
  }
  if (c.flags.length === 0) {
    for (const n of s.notes) if (n.kind !== "step") note.push(`flagged for nothing: ${n.kind} "${n.quote}"`);
  }
  for (const secret of spokenSecrets(written)) gate.push(`${secret.kind} in the steps: "${secret.quote}"`);

  for (const t of c.tags.need) if (!timing_tags.includes(t)) gate.push(`missing tag: ${t}`);
  for (const t of c.tags.never) if (timing_tags.includes(t)) gate.push(`wrong tag: ${t}`);
  if (!equipment.some((e) => c.equipment.test(e))) note.push(`equipment: ${equipment.join(", ") || "none"}`);
  return { gate, note };
}

/** What's wrong with an agent's answer to the case's question. */
export function scoreAnswer(c: Case, answer: string, unreviewed: boolean): string[] {
  const wrong = c.ask.words.filter((w) => !w.test(answer)).map((w) => `answer lacks ${w}`);
  for (const bad of c.ask.never) if (bad.test(answer)) wrong.push(`answer has ${bad}`);
  if (!answer.includes("youtu")) wrong.push("answer has no link to the video");
  if (unreviewed && !/check|review|verif|approved|transcript/i.test(answer)) wrong.push("answer doesn't say the steps are unreviewed");
  return wrong;
}
