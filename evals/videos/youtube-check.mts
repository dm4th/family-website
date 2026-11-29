// How-To Videos checks (PRD 41, slice 1).
//
// Two pieces of pure logic carry real risk:
//
//   1. Link parsing. People paste whatever their phone's Share button gives
//      them. A parser that misses a form blocks a real video; one that is too
//      loose stores a non-video and renders a broken player.
//   2. Resumable upload recovery. Dad uploads over cellular. A bug in "resume
//      from the last byte YouTube confirmed" either restarts a 1 GB upload from
//      zero or, worse, skips bytes and produces a corrupt video. That can't be
//      tested against YouTube from CI, so it's run here against a simulated
//      upload server that drops connections, loses responses and hides the
//      Range header, and the reassembled bytes are compared to the original.
//
// Usage:
//   npx tsx evals/videos/youtube-check.mts

import { parseYouTubeId, youTubeEmbedUrl } from "@/lib/youtube/ids";
import { nextOffsetFromRange, uploadToYouTube, UploadError } from "@/lib/youtube/resumable-upload";

let failures = 0;
let checks = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  checks += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) return;
  failures += 1;
  console.error(`FAIL ${label}\n  expected ${e}\n  actual   ${a}`);
}

// ---- 1. Link parsing ---------------------------------------------------------
const ID = "dQw4w9WgXcQ";
const accepted: string[] = [
  ID,
  `https://youtu.be/${ID}`,
  `https://youtu.be/${ID}?si=AbCdEf123`,
  `youtu.be/${ID}`,
  `https://www.youtube.com/watch?v=${ID}`,
  `https://www.youtube.com/watch?v=${ID}&t=42s`,
  `https://www.youtube.com/watch?feature=share&v=${ID}`,
  `https://m.youtube.com/watch?v=${ID}`,
  `www.youtube.com/watch?v=${ID}`,
  `https://youtube.com/shorts/${ID}?feature=share`,
  `https://www.youtube.com/live/${ID}`,
  `https://www.youtube.com/embed/${ID}`,
  `https://www.youtube-nocookie.com/embed/${ID}?rel=0`,
  `https://studio.youtube.com/video/${ID}/edit`,
  `  https://youtu.be/${ID}  `,
  `http://youtu.be/${ID}`,
];
for (const input of accepted) eq(`accepts ${input}`, parseYouTubeId(input), ID);

const rejected: string[] = [
  "",
  "not a link",
  "https://www.youtube.com/",
  "https://www.youtube.com/playlist?list=PL1234567890",
  "https://www.youtube.com/@MathiesonFamily",
  "https://www.youtube.com/channel/UC1234567890123456789012",
  `https://evil.example.com/watch?v=${ID}`,
  `https://youtube.com.evil.example/watch?v=${ID}`,
  "https://youtu.be/short",
  `https://youtu.be/${ID}x`,
  `javascript:alert(1)//youtu.be/${ID}`,
  `https://www.youtube.com/watch?v=${ID.slice(0, 10)}"`,
];
for (const input of rejected) eq(`rejects ${JSON.stringify(input)}`, parseYouTubeId(input), null);

eq(
  "embed is privacy-enhanced",
  youTubeEmbedUrl(ID).startsWith(`https://www.youtube-nocookie.com/embed/${ID}?`),
  true,
);

eq("range 0-1023 -> 1024", nextOffsetFromRange("bytes=0-1023"), 1024);
eq("no range -> null", nextOffsetFromRange(null), null);
eq("garbage range -> null", nextOffsetFromRange("bytes=5-9"), null);

// ---- 2. Resumable upload against a simulated YouTube --------------------------

type Behaviour = {
  /** Drop the connection (status 0) on these chunk-PUT attempts (1-based). */
  dropOnAttempt?: Set<number>;
  /** On these attempts, accept the bytes but lose the response (status 0). */
  loseResponseOnAttempt?: Set<number>;
  /** Accept only part of a chunk on these attempts. */
  partialOnAttempt?: Set<number>;
  /** Pretend CORS hides the Range header. */
  hideRange?: boolean;
  /** Return 503 on these attempts. */
  serverErrorOnAttempt?: Set<number>;
  /** Session expired from this attempt on. */
  expireFromAttempt?: number;
};

class FakeServer {
  received = new Uint8Array(0);
  attempts = 0;
  statusQueries = 0;
  constructor(
    readonly total: number,
    readonly b: Behaviour,
  ) {}
  private range() {
    return this.received.length === 0 ? null : `bytes=0-${this.received.length - 1}`;
  }
  async handle(headers: Record<string, string>, body: Blob | null) {
    const cr = headers["Content-Range"];
    const exposed = (r: string | null) => (this.b.hideRange ? null : r);
    if (cr === `bytes */${this.total}`) {
      this.statusQueries += 1;
      if (this.received.length === this.total) {
        return { status: 200, range: null, body: JSON.stringify({ id: ID }) };
      }
      return { status: 308, range: exposed(this.range()), body: "" };
    }
    this.attempts += 1;
    const n = this.attempts;
    if (this.b.expireFromAttempt && n >= this.b.expireFromAttempt) {
      return { status: 404, range: null, body: "" };
    }
    if (this.b.dropOnAttempt?.has(n)) return { status: 0, range: null, body: "" };
    if (this.b.serverErrorOnAttempt?.has(n)) return { status: 503, range: null, body: "" };

    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr ?? "");
    if (!m || !body) throw new Error(`bad Content-Range ${cr}`);
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start !== this.received.length) {
      // Real YouTube refuses a chunk that doesn't start where it left off.
      return { status: 308, range: exposed(this.range()), body: "" };
    }
    let bytes = new Uint8Array(await body.arrayBuffer());
    if (bytes.length !== end - start + 1) throw new Error("chunk length mismatch");
    if (this.b.partialOnAttempt?.has(n)) bytes = bytes.slice(0, Math.floor(bytes.length / 2));
    const next = new Uint8Array(this.received.length + bytes.length);
    next.set(this.received);
    next.set(bytes, this.received.length);
    this.received = next;

    if (this.b.loseResponseOnAttempt?.has(n)) return { status: 0, range: null, body: "" };
    if (this.received.length === this.total) {
      return { status: 201, range: null, body: JSON.stringify({ id: ID }) };
    }
    return { status: 308, range: exposed(this.range()), body: "" };
  }
}

let server: FakeServer;

// Minimal XMLHttpRequest stand-in that routes to the fake server.
class FakeXHR {
  status = 0;
  responseText = "";
  upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private headers: Record<string, string> = {};
  private range: string | null = null;
  open() {}
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  getResponseHeader(name: string) {
    return name.toLowerCase() === "range" ? this.range : null;
  }
  abort() {
    this.onabort?.();
  }
  send(body: Blob | null) {
    void server.handle(this.headers, body).then((r) => {
      if (body) this.upload.onprogress?.({ loaded: body.size });
      if (r.status === 0) return this.onerror?.();
      this.status = r.status;
      this.range = r.range;
      this.responseText = r.body;
      this.onload?.();
    });
  }
}
(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXHR;
// Backoff sleeps are real; shrink them so the suite runs in seconds.
const realSetTimeout = globalThis.setTimeout;
(globalThis as unknown as { setTimeout: unknown }).setTimeout = ((fn: () => void) =>
  realSetTimeout(fn, 1)) as unknown;

const CHUNK = 32 * 256 * 1024;
function makeFile(size: number): File {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31 + 7) & 0xff;
  return new File([data], "clip.mp4", { type: "video/mp4" });
}
async function sameBytes(file: File, got: Uint8Array) {
  const want = new Uint8Array(await file.arrayBuffer());
  if (want.length !== got.length) return false;
  for (let i = 0; i < want.length; i++) if (want[i] !== got[i]) return false;
  return true;
}

async function scenario(label: string, size: number, b: Behaviour, expectError?: string) {
  const file = makeFile(size);
  server = new FakeServer(size, b);
  let maxProgress = 0;
  let progressWentBackwardsPastConfirmed = false;
  try {
    const id = await uploadToYouTube("https://www.googleapis.com/upload/fake", file, {
      onProgress: (sent, total) => {
        if (sent > total) progressWentBackwardsPastConfirmed = true;
        maxProgress = Math.max(maxProgress, sent);
      },
    });
    if (expectError) {
      eq(`${label}: expected an error`, "resolved", expectError);
      return;
    }
    eq(`${label}: video id`, id, ID);
    eq(`${label}: bytes identical`, await sameBytes(file, server.received), true);
    eq(`${label}: progress reached 100%`, maxProgress, size);
    eq(`${label}: progress never over total`, progressWentBackwardsPastConfirmed, false);
  } catch (err) {
    if (expectError) {
      eq(`${label}: error kind`, (err as Error).name, expectError);
    } else {
      eq(`${label}: unexpected error`, (err as Error).message, null);
    }
  }
}

const SIZE = CHUNK * 3 + 12345; // four chunks, the last one short

await scenario("clean upload", SIZE, {});
await scenario("single small chunk", 1000, {});
await scenario("exact chunk multiple", CHUNK * 2, {});
await scenario("drop on chunk 2", SIZE, { dropOnAttempt: new Set([2]) });
await scenario("drop twice in a row", SIZE, { dropOnAttempt: new Set([2, 3]) });
await scenario("response lost after bytes landed", SIZE, { loseResponseOnAttempt: new Set([2]) });
await scenario("final response lost", SIZE, { loseResponseOnAttempt: new Set([4]) });
await scenario("partial chunk accepted", SIZE, { partialOnAttempt: new Set([2]) });
await scenario("503 then recover", SIZE, { serverErrorOnAttempt: new Set([1, 3]) });
await scenario("range header hidden by CORS", SIZE, { hideRange: true });
await scenario("range hidden + response lost", SIZE, {
  hideRange: true,
  loseResponseOnAttempt: new Set([2]),
});
await scenario("session expired", SIZE, { expireFromAttempt: 2 }, "UploadError");
await scenario(
  "connection never comes back",
  SIZE,
  { dropOnAttempt: new Set(Array.from({ length: 50 }, (_, i) => i + 2)) },
  "UploadError",
);

// Resume after a stall: the second call starts from what the server has.
{
  const file = makeFile(SIZE);
  server = new FakeServer(SIZE, { dropOnAttempt: new Set(Array.from({ length: 11 }, (_, i) => i + 3)) });
  let stalled = false;
  try {
    await uploadToYouTube("https://www.googleapis.com/upload/fake", file);
  } catch (err) {
    stalled = err instanceof UploadError && err.retryable;
  }
  eq("stall is retryable", stalled, true);
  const before = server.received.length;
  server.b.dropOnAttempt?.clear();
  const id = await uploadToYouTube("https://www.googleapis.com/upload/fake", file, {}, undefined, {
    resume: true,
  });
  eq("resume: picks up mid-file (didn't restart)", before > 0, true);
  eq("resume: video id", id, ID);
  eq("resume: bytes identical", await sameBytes(file, server.received), true);
}

console.log(`${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
