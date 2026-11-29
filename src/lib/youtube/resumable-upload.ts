// Browser-side resumable upload to YouTube (PRD 41). Browser only.
//
// The server opens the session (see startVideoUpload) and hands us a one-time
// session URI. We PUT the file to it in chunks. Each chunk is a multiple of
// 256 KiB, as Google requires. The protocol:
//
//   PUT <session>  Content-Range: bytes <start>-<end>/<total>   (chunk)
//     -> 308 Resume Incomplete, Range: bytes=0-<last byte received>
//     -> 200/201 with the video resource JSON once the last byte lands
//
//   PUT <session>  Content-Range: bytes */<total>   (empty body: "where are we?")
//     -> 308 with Range (or no Range = nothing received yet), or 200/201
//
// A dropped connection (cellular, a tunnel, a sleeping phone) is retried with
// backoff from the last byte YouTube confirmed, so a 1 GB clip never restarts
// from zero. XMLHttpRequest rather than fetch: fetch has no upload progress.
//
// The session URI is a short-lived capability for this one upload. It is kept
// in memory only: never logged, never stored.

import { UPLOAD_CHUNK_BYTES } from "./ids";

export type UploadPhase = "uploading" | "reconnecting";

export type UploadCallbacks = {
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  onPhase?: (phase: UploadPhase) => void;
};

export class UploadError extends Error {
  constructor(
    message: string,
    /** False when retrying can't help (session expired, YouTube refused). */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

type PutResult = {
  status: number;
  range: string | null;
  body: string;
};

function put(
  url: string,
  headers: Record<string, string>,
  body: Blob | null,
  signal: AbortSignal | undefined,
  onUploadProgress?: (loaded: number) => void,
): Promise<PutResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    if (onUploadProgress) {
      xhr.upload.onprogress = (e) => onUploadProgress(e.loaded);
    }
    xhr.onload = () =>
      resolve({
        status: xhr.status,
        range: xhr.getResponseHeader("Range"),
        body: typeof xhr.responseText === "string" ? xhr.responseText : "",
      });
    // A network failure (or a CORS refusal, which looks identical) surfaces as
    // status 0 so the caller's retry logic handles both the same way.
    xhr.onerror = () => resolve({ status: 0, range: null, body: "" });
    xhr.ontimeout = () => resolve({ status: 0, range: null, body: "" });
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Upload cancelled", "AbortError"));
        return;
      }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.send(body);
  });
}

/** "bytes=0-1048575" -> the next byte to send (1048576). Null if unreadable. */
export function nextOffsetFromRange(range: string | null): number | null {
  if (!range) return null;
  const m = /bytes=0-(\d+)/.exec(range);
  return m ? Number(m[1]) + 1 : null;
}

function parseVideoId(body: string): string | null {
  try {
    const json = JSON.parse(body) as { id?: unknown };
    return typeof json.id === "string" ? json.id : null;
  } catch {
    return null;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("Upload cancelled", "AbortError"));
      },
      { once: true },
    );
  });
}

/** Wait until the browser says it's back online (or a cap passes). */
function waitForOnline(signal?: AbortSignal): Promise<void> {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    navigator.onLine !== false
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      window.removeEventListener("online", done);
      resolve();
    };
    window.addEventListener("online", done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

const MAX_CONSECUTIVE_FAILURES = 10;

/**
 * Upload `file` to the session and resolve with the new YouTube video ID.
 * Rejects with UploadError (or an AbortError if `signal` fires).
 */
export async function uploadToYouTube(
  sessionUri: string,
  file: File,
  callbacks: UploadCallbacks = {},
  signal?: AbortSignal,
  opts: { resume?: boolean } = {},
): Promise<string> {
  const total = file.size;
  let offset = 0;
  let failures = 0;

  const report = (sent: number) => callbacks.onProgress?.(Math.min(sent, total), total);
  report(0);

  // Ask YouTube how much it already has. Used after any failed chunk.
  // Once complete, YouTube answers the status query with the video resource,
  // so a lost final response can still be recovered.
  async function queryOffset(): Promise<number | { done: string | null } | null> {
    const res = await put(sessionUri, { "Content-Range": `bytes */${total}` }, null, signal);
    if (res.status === 200 || res.status === 201) return { done: parseVideoId(res.body) };
    if (res.status === 308) return nextOffsetFromRange(res.range) ?? 0;
    if (res.status === 404 || res.status === 410) {
      throw new UploadError(
        "The upload expired before it finished. Please start it again.",
        false,
      );
    }
    return null;
  }

  // "Try Again" after a stall: start from whatever YouTube already has.
  if (opts.resume) {
    const known = await queryOffset();
    if (known !== null && typeof known === "object" && known.done) return known.done;
    if (typeof known === "number") offset = known;
    report(offset);
  }

  while (true) {
    if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");

    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, total);
    const chunk = file.slice(offset, end);
    const res = await put(
      sessionUri,
      { "Content-Range": `bytes ${offset}-${end - 1}/${total}` },
      chunk,
      signal,
      (loaded) => report(offset + loaded),
    );

    if (res.status === 200 || res.status === 201) {
      report(total);
      const id = parseVideoId(res.body);
      if (!id) throw new UploadError("YouTube finished but didn't say which video it made.", false);
      return id;
    }

    if (res.status === 308) {
      // Normally YouTube confirms the whole chunk. If the Range header isn't
      // readable, assume it took the chunk; a later status query corrects us.
      offset = nextOffsetFromRange(res.range) ?? end;
      failures = 0;
      callbacks.onPhase?.("uploading");
      report(offset);
      continue;
    }

    if (res.status === 404 || res.status === 410) {
      throw new UploadError("The upload expired before it finished. Please start it again.", false);
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      throw new UploadError(
        `YouTube refused the upload (error ${res.status}). Please try again, or paste a link instead.`,
        false,
      );
    }

    // Status 0 (connection dropped), 408, 429 or 5xx: back off and resume.
    failures += 1;
    if (failures > MAX_CONSECUTIVE_FAILURES) {
      throw new UploadError(
        "The connection keeps dropping. Your progress is saved for now: press Try Again when you have a better signal.",
        true,
      );
    }
    callbacks.onPhase?.("reconnecting");
    await waitForOnline(signal);
    await sleep(Math.min(1000 * 2 ** (failures - 1), 30_000) + Math.random() * 500, signal);

    try {
      const known = await queryOffset();
      if (known !== null && typeof known === "object") {
        report(total);
        if (known.done) return known.done;
        throw new UploadError(
          "The upload finished but YouTube didn't say which video it made. Ask an admin to paste its link from YouTube Studio.",
          false,
        );
      }
      if (known !== null) {
        offset = known;
        report(offset);
      }
    } catch (err) {
      if (err instanceof UploadError || (err as Error).name === "AbortError") throw err;
      // Status query itself failed; loop and try again.
    }
  }
}
