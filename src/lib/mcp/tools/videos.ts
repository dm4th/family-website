// How-to videos as agents read them (PRD 41 s2). get_property and search_how_to
// use the first part; get_video_transcript reads a transcript through.
//
// Only approved steps are given as steps. Before that an agent gets the raw
// transcript, marked as unreviewed. Titles, steps and transcripts are people's
// words, some of them strangers', so each comes as {written_by, text}.

import { z } from "zod";

import { TIMING_LABELS } from "@/lib/videos/steps";
import type { VideoSteps } from "@/lib/videos/steps";
import { youTubeWatchUrl } from "@/lib/youtube/ids";
import { ToolRefusal, defineTool, type ToolData } from "../registry";
import { FAMILY, quoted } from "../two-step";
import { READ_ONLY, countWords } from "./shared";

export type VideoRow = VideoSteps & {
  id: string;
  youtube_id: string;
  title: string;
  transcript: string | null;
  summary_status: "none" | "proposed" | "approved";
};

const APPROVED = "a family member, or drafted from the video by AI and approved by one";
const SPOKEN = "whoever speaks in the video, or whoever typed the transcript";
const UNREVIEWED =
  "Nobody in the family has checked steps for this video. This is only what was said in it, and it may have mistakes. Tell the person that, and give them the video's link.";

/** How much of a transcript search_how_to gives, and get_video_transcript. */
const EXCERPT = 1_500;
const PART = 8_000;

const numbered = (steps: string[]) => steps.map((s, i) => `${i + 1}. ${s}`).join("\n");

/** One video, without its transcript. */
export function describeVideo(v: VideoRow) {
  const approved = v.summary_status === "approved";
  return {
    id: v.id,
    title: quoted(FAMILY, v.title),
    url: youTubeWatchUrl(v.youtube_id),
    steps_approved: approved,
    ...(approved
      ? {
          summary: quoted(APPROVED, v.summary),
          steps: quoted(APPROVED, numbered(v.steps)),
          when_it_matters: v.timing_tags.map((tag) => ({ tag, means: TIMING_LABELS[tag] })),
          equipment: quoted(APPROVED, v.equipment.join(", ")),
        }
      : {}),
    transcript: v.transcript
      ? {
          reviewed: approved,
          total_characters: v.transcript.length,
          read_it_with: "get_video_transcript",
        }
      : null,
  };
}

/** What agents may see of a video, to search: never a draft. */
export function videoWords(v: VideoRow): (string | null)[] {
  return [...describedWords(v), v.transcript];
}

function describedWords(v: VideoRow): (string | null)[] {
  return v.summary_status === "approved"
    ? [v.title, v.summary, ...v.steps, ...v.equipment, ...v.timing_tags.map((t) => TIMING_LABELS[t])]
    : [v.title];
}

/** Lowercase, accents dropped, and every character still in its place. */
function foldInPlace(s: string): string {
  return /^[\x00-\x7f]*$/.test(s)
    ? s.toLowerCase()
    : s.replace(/[^\x00-\x7f]/g, (c) => {
        const plain = c.normalize("NFD")[0].toLowerCase();
        return plain.length === 1 ? plain : c;
      }).toLowerCase().slice(0, s.length);
}

/** A cut at `at` or a little before it, between words. */
function wordStart(text: string, at: number): number {
  if (at <= 0) return 0;
  if (at >= text.length) return text.length;
  const space = text.slice(Math.max(0, at - 40), at).search(/\s\S*$/);
  if (space >= 0) return Math.max(0, at - 40) + space + 1;
  // One very long word: just don't split a character in two.
  return /[\uDC00-\uDFFF]/.test(text[at]) ? at - 1 : at;
}

/** Where the stretch of `size` characters with the most of these words starts. */
export function bestStart(transcript: string, words: string[], size: number): number {
  const text = foldInPlace(transcript);
  const hits: { at: number; word: number }[] = [];
  words.forEach((w, word) => {
    for (let at = text.indexOf(w), n = 0; at >= 0 && n < 2_000; at = text.indexOf(w, at + w.length), n++) {
      hits.push({ at, word });
    }
  });
  hits.sort((a, b) => a.at - b.at);
  const lead = 200;
  let best = { at: 0, distinct: 0, total: 0 };
  const inside = new Array<number>(words.length).fill(0);
  let end = 0;
  for (let i = 0; i < hits.length; i++) {
    while (end < hits.length && hits[end].at < hits[i].at + size - lead) inside[hits[end++].word]++;
    const distinct = inside.filter(Boolean).length;
    if (distinct > best.distinct || (distinct === best.distinct && end - i > best.total)) {
      best = { at: hits[i].at, distinct, total: end - i };
    }
    inside[hits[i].word]--;
  }
  return wordStart(transcript, best.at - lead);
}

function transcriptPart(v: VideoRow & { transcript: string }, from: number, size: number): ToolData {
  const start = wordStart(v.transcript, from);
  const end = start + size >= v.transcript.length ? v.transcript.length : Math.max(wordStart(v.transcript, start + size), start + 1);
  const reviewed = v.summary_status === "approved";
  return {
    reviewed,
    ...(reviewed ? {} : { about_unreviewed: UNREVIEWED }),
    ...quoted(SPOKEN, v.transcript.slice(start, end)),
    from: start,
    to: end,
    total_characters: v.transcript.length,
    next_offset: end < v.transcript.length ? end : null,
  };
}

/**
 * A video a search found. Approved steps come whole: half a set of steps is
 * worse than none. The transcript comes when the steps don't cover the question.
 */
export function videoFound(v: VideoRow, words: string[]): ToolData {
  const about = describeVideo(v);
  const { transcript } = v;
  if (!transcript || words.length === 0) return about;
  const covered = countWords(words, ...describedWords(v)) === words.length;
  if (about.steps_approved && covered) return about;
  if (countWords(words, transcript) === 0 && about.steps_approved) return about;
  return {
    ...about,
    transcript: {
      ...transcriptPart({ ...v, transcript }, bestStart(transcript, words, EXCERPT), EXCERPT),
      read_the_rest_with: "get_video_transcript",
    },
  };
}

export const getVideoTranscript = defineTool({
  name: "get_video_transcript",
  title: "Get a How-To Video's Transcript",
  description:
    "What's said in one how-to video, with its link and any approved steps. Long transcripts come in parts: call it again with next_offset as the offset for the rest. Prefer approved steps when there are some. A transcript with reviewed false hasn't been checked by anyone, so say so.",
  roles: ["member", "admin", "guest"],
  input: z.object({
    video_id: z.guid().describe("The video's id, from get_property or search_how_to."),
    offset: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(0)
      .describe("How many characters to skip. Use next_offset from the last part."),
  }),
  annotations: READ_ONLY,
  async run({ video_id, offset }, ctx) {
    const { data, error } = await ctx.supabase
      .from("property_videos")
      .select("id, youtube_id, title, transcript, summary, steps, timing_tags, equipment, summary_status, properties(slug, name)")
      .eq("id", video_id)
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      throw new ToolRefusal(
        "No video with that id is visible to this member. search_how_to and get_property give the ids that are.",
      );
    }
    const { properties, ...row } = data as unknown as VideoRow & { properties: { slug: string; name: string } };
    const about = { property: properties, page_url: `${ctx.origin}/properties/${properties.slug}`, ...describeVideo(row) };
    const { transcript } = row;
    if (!transcript) return { ...about, message: "Nobody has added a transcript for this video." };
    if (offset >= transcript.length) {
      throw new ToolRefusal(`That's past the end. The transcript has ${transcript.length} characters.`);
    }
    return { ...about, transcript: transcriptPart({ ...row, transcript }, offset, PART) };
  },
});
