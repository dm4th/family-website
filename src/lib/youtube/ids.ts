// Browser-safe YouTube helpers (PRD 41). No server imports: the add-video form
// uses these to check a pasted link before it ever reaches the server, and the
// server action runs them again because the browser can't be trusted.

const ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** True for a bare 11-character YouTube video ID. */
export function isYouTubeId(value: string): boolean {
  return ID_RE.test(value);
}

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

/**
 * Normalize anything a person might paste into an 11-character video ID, or
 * null if it isn't a YouTube video link. Accepts:
 *
 *   https://youtu.be/ID?si=…            (the phone Share button)
 *   https://www.youtube.com/watch?v=ID&t=30s
 *   https://m.youtube.com/watch?v=ID
 *   https://www.youtube.com/shorts/ID   /live/ID   /embed/ID   /v/ID
 *   https://studio.youtube.com/video/ID/edit   (copied from YouTube Studio)
 *   https://www.youtube-nocookie.com/embed/ID
 *   a bare ID, or any of the above without the scheme
 *
 * Playlists, channels and search pages return null: they aren't one video.
 */
export function parseYouTubeId(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  if (isYouTubeId(raw)) return raw;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);

  let candidate: string | null = null;
  if (host === "youtu.be" || host === "www.youtu.be") {
    candidate = parts[0] ?? null;
  } else if (host === "studio.youtube.com") {
    if (parts[0] === "video") candidate = parts[1] ?? null;
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (parts[0] === "watch") {
      candidate = url.searchParams.get("v");
    } else if (["shorts", "live", "embed", "v", "e"].includes(parts[0] ?? "")) {
      candidate = parts[1] ?? null;
    }
  }

  return candidate && isYouTubeId(candidate) ? candidate : null;
}

/** The thumbnail YouTube serves for every video; no API call needed. */
export function youTubeThumbnailUrl(id: string): string {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

/**
 * The privacy-enhanced embed (PRD 41: viewers' browsers contact Google only
 * once they press play, and youtube-nocookie.com doesn't set tracking cookies
 * until then). `rel=0` keeps related videos to the same channel.
 */
export function youTubeEmbedUrl(id: string, opts?: { autoplay?: boolean }): string {
  const params = new URLSearchParams({ rel: "0", modestbranding: "1" });
  if (opts?.autoplay) params.set("autoplay", "1");
  return `https://www.youtube-nocookie.com/embed/${id}?${params.toString()}`;
}

/** The link someone can open on YouTube itself (or share). */
export function youTubeWatchUrl(id: string): string {
  return `https://youtu.be/${id}`;
}

// ---- Upload limits (shared by the form and the server action) -------------

/** Per-user site uploads per rolling 24 hours (PRD 41 security table). */
export const UPLOADS_PER_DAY = 5;

/**
 * 4 GB. A phone records about 1 GB per 10 minutes at 1080p, so this fits a
 * full 15-minute clip with room to spare; a 4K clip that long won't fit, and
 * the form says to record at 1080p.
 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * YouTube itself caps channels that haven't verified a phone number at 15
 * minutes. How-to clips should be far shorter anyway; the form checks the
 * file's duration before uploading so nobody waits for a doomed upload.
 */
export const MAX_UPLOAD_SECONDS = 15 * 60;

/**
 * Chunk size for the resumable upload. Google requires multiples of 256 KiB
 * (except the last chunk). 8 MiB balances progress-bar smoothness against
 * request overhead, and a dropped connection costs at most one chunk.
 */
export const UPLOAD_CHUNK_BYTES = 32 * 256 * 1024;
