import "server-only";

import { isYouTubeId } from "./ids";

// Asks YouTube whether a video can be shown on the site (PRD 47 s2). oEmbed is
// YouTube's public, keyless address for that. The only thing that varies in the
// request is the video's id: never a link someone gave, and no redirect is
// followed.
//
// It doesn't say whether a video is Unlisted or Public.

const TIMEOUT_MS = 5000;
/** A real answer is about 1 KB. */
const MAX_ANSWER_BYTES = 32 * 1024;
const MAX_NAME = 300;

export type VideoCheck =
  /** `title` and `channel` are the uploader's own words. */
  | { state: "found"; title: string | null; channel: string | null }
  /** Private, deleted, not embeddable, or perhaps still processing. */
  | { state: "unavailable" }
  /** YouTube didn't say either way. */
  | { state: "no_answer" };

/** The body as text, or null once it's over the limit. */
async function readUpTo(res: Response, max: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

const name = (value: unknown) =>
  typeof value === "string" ? value.trim().slice(0, MAX_NAME) || null : null;

export async function checkYouTubeVideo(id: string): Promise<VideoCheck> {
  if (!isYouTubeId(id)) return { state: "unavailable" };
  const url = new URL("https://www.youtube.com/oembed");
  url.searchParams.set("format", "json");
  url.searchParams.set("url", `https://www.youtube.com/watch?v=${id}`);
  try {
    const res = await fetch(url, {
      redirect: "manual",
      cache: "no-store",
      // Covers reading the answer too.
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return { state: [400, 401, 403, 404].includes(res.status) ? "unavailable" : "no_answer" };
    }
    const text = await readUpTo(res, MAX_ANSWER_BYTES);
    const answer: unknown = text === null ? null : JSON.parse(text);
    if (!answer || typeof answer !== "object" || !("type" in answer) || answer.type !== "video") {
      return { state: "no_answer" };
    }
    const { title, author_name } = answer as { title?: unknown; author_name?: unknown };
    return { state: "found", title: name(title), channel: name(author_name) };
  } catch (err) {
    console.error("[youtube] oEmbed didn't answer", err instanceof Error ? err.name : "");
    return { state: "no_answer" };
  }
}
