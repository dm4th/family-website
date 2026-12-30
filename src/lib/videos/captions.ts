// Fetched captions (PRD 41 s2b): when to ask YouTube, which track to take, and
// turning it into a transcript like a pasted one. No network and no secrets here.

import type { CaptionsStatus } from "@/lib/db/schema";
import { spokenSecrets } from "./steps";

export type CaptionsRow = {
  transcript: string | null;
  transcript_source: "auto" | "manual" | null;
  processing_status: "processing" | "ready" | "failed";
  captions_status: CaptionsStatus | null;
  captions_checks: number;
  captions_checked_at: string | null;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The wait before each further check that a page visit makes. After the last, only the button asks. */
const WAITS = [10 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR, 24 * HOUR, 72 * HOUR, 168 * HOUR];
export const VISIT_CHECKS_MAX = WAITS.length + 1;
const BUTTON_WAIT = 15 * MINUTE;
const REVIEW_WAIT = MINUTE;

/** Nobody has put a transcript here, or taken one away. */
export function wantsCaptions(v: CaptionsRow): boolean {
  return v.transcript === null && v.transcript_source === null && v.processing_status === "ready";
}

/** Whether to ask YouTube now. A check costs quota that the whole site shares. */
export function captionsDue(v: CaptionsRow, byHand: boolean, now = Date.now()): boolean {
  if (!wantsCaptions(v) || v.captions_status === "other_channel") return false;
  if (!v.captions_checked_at) return true;
  const since = now - Date.parse(v.captions_checked_at);
  if (byHand) return since >= (v.captions_status === "review" ? REVIEW_WAIT : BUTTON_WAIT);
  if (v.captions_status === "review" || v.captions_checks >= VISIT_CHECKS_MAX) return false;
  return since >= WAITS[Math.max(0, v.captions_checks - 1)];
}

export type CaptionTrack = {
  id: string;
  kind: string;
  language: string;
  status: string;
  isDraft: boolean;
};

/** A track someone wrote before an automatic one, and English before others. */
export function pickTrack(tracks: CaptionTrack[]): CaptionTrack | null {
  const rank = (t: CaptionTrack) =>
    (t.kind.toLowerCase() === "asr" ? 2 : 0) + (/^en\b/i.test(t.language) ? 0 : 1);
  return (
    tracks
      .filter((t) => t.status === "serving" && !t.isDraft && t.kind.toLowerCase() !== "forced")
      .sort((a, b) => rank(a) - rank(b))[0] ?? null
  );
}

/** Whether a person should look before it's saved. Read without the times, which can split a code in two. */
export function needsReview(transcript: string): boolean {
  return spokenSecrets(transcript.replace(/^(?:\d+:)?\d+:\d{2}$/gm, " ").replace(/\s+/g, " ")).length > 0;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

/** An SRT file as YouTube's own transcript reads: a time, then what was said. */
export function captionText(srt: string): string {
  const out: string[] = [];
  let last = "";
  for (const block of srt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    const time = at < 0 ? null : lines[at].match(/^\s*(\d{1,3}):(\d{2}):(\d{2})/);
    if (!time) continue;
    const said = lines
      .slice(at + 1)
      .join(" ")
      .replace(/<[^<>]*>/g, "")
      .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => ENTITIES[e])
      .replace(/\s+/g, " ")
      .trim();
    if (!said || said === last) continue;
    last = said;
    const [h, m, s] = [Number(time[1]), Number(time[2]), time[3]];
    out.push(`${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${s}`, said);
  }
  return out.join("\n");
}
