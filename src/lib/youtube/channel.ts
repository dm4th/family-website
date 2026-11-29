import "server-only";

/**
 * The family YouTube channel client (PRD 41). SERVER ONLY.
 *
 * This file holds the site's one standing third-party credential: a refresh
 * token for the family Brand channel, scoped to `youtube.upload` +
 * `youtube.readonly` in slice 1 (upload and check processing; it cannot edit or
 * delete videos). Rules, from PRD 41's security table:
 *
 *   * The token lives in Vercel's PRODUCTION env only. Preview builds run
 *     branch code, so they never get it; without it the upload door doesn't
 *     render and the paste-a-link path still works.
 *   * Neither the token, an access token minted from it, nor an upload session
 *     URI is ever logged, stored in the database, or sent to the browser
 *     (except the session URI, which goes to the one browser doing the upload).
 *   * The browser only ever receives the one-time session URI for its own
 *     upload. Revocation steps are in PRD 41's Implementation section.
 *
 * Env:
 *   YOUTUBE_OAUTH_CLIENT_ID / YOUTUBE_OAUTH_CLIENT_SECRET  the Google Cloud
 *     project's Web OAuth client (needed to connect and to refresh)
 *   YOUTUBE_CHANNEL_ID     the family channel's ID ("UC…"), so a connect from
 *     the wrong Google account is refused and uploads can be verified
 *   YOUTUBE_REFRESH_TOKEN  produced once by /admin/youtube, pasted into Vercel
 */

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
];

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";

/** "Howto & Style", the closest YouTube category for these clips. */
const HOWTO_CATEGORY_ID = "26";

function env(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}

export function expectedChannelId(): string | null {
  return env("YOUTUBE_CHANNEL_ID");
}

/** Everything the admin connect flow needs (no refresh token yet). */
export function youTubeConnectConfigured(): boolean {
  return Boolean(
    env("YOUTUBE_OAUTH_CLIENT_ID") &&
      env("YOUTUBE_OAUTH_CLIENT_SECRET") &&
      env("YOUTUBE_CHANNEL_ID"),
  );
}

/** Site uploads are possible: connect config plus the stored refresh token. */
export function youTubeUploadConfigured(): boolean {
  return youTubeConnectConfigured() && Boolean(env("YOUTUBE_REFRESH_TOKEN"));
}

export class YouTubeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "YouTubeError";
  }
}

// ---- Access tokens ----------------------------------------------------------

// Cached per server instance. An access token is good for an hour; refreshing
// on every request would be wasteful but harmless.
let cached: { token: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const clientId = env("YOUTUBE_OAUTH_CLIENT_ID");
  const clientSecret = env("YOUTUBE_OAUTH_CLIENT_SECRET");
  const refreshToken = env("YOUTUBE_REFRESH_TOKEN");
  if (!clientId || !clientSecret || !refreshToken) {
    throw new YouTubeError("The family YouTube channel isn't connected.");
  }

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || !body.access_token) {
    // `invalid_grant` means the token was revoked or expired (e.g. the consent
    // screen was left in Testing mode). Log the code, never the token.
    console.error("[youtube] token refresh failed:", res.status, body.error);
    throw new YouTubeError(
      body.error === "invalid_grant"
        ? "The YouTube connection has expired. An admin needs to reconnect the channel."
        : "Couldn't reach YouTube. Please try again in a minute.",
      res.status,
    );
  }
  cached = {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
  };
  return cached.token;
}

// ---- Upload sessions --------------------------------------------------------

/**
 * Open a resumable upload session on the family channel and return its session
 * URI. The browser then PUTs the file to that URI directly; nothing streams
 * through Vercel. `origin` must be the site origin the browser will upload
 * from: Google ties CORS on the session URI to the Origin that opened it.
 *
 * The video is created UNLISTED, embeddable, not made for kids.
 */
export async function openResumableUpload(opts: {
  title: string;
  description: string;
  fileSize: number;
  mimeType: string;
  origin: string;
}): Promise<string> {
  const token = await accessToken();
  const res = await fetch(UPLOAD_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(opts.fileSize),
      "X-Upload-Content-Type": opts.mimeType,
      Origin: opts.origin,
    },
    body: JSON.stringify({
      snippet: {
        title: opts.title,
        description: opts.description,
        categoryId: HOWTO_CATEGORY_ID,
      },
      status: {
        privacyStatus: "unlisted",
        embeddable: true,
        selfDeclaredMadeForKids: false,
      },
    }),
    cache: "no-store",
  });
  const location = res.headers.get("location");
  if (!res.ok || !location) {
    const detail = await res.text().catch(() => "");
    console.error(
      "[youtube] opening upload session failed:",
      res.status,
      detail.slice(0, 300),
    );
    if (res.status === 403 && /quota/i.test(detail)) {
      throw new YouTubeError(
        "YouTube's daily upload limit for the family channel is used up. Try again tomorrow.",
        res.status,
      );
    }
    throw new YouTubeError(
      "YouTube didn't accept the upload. Please try again in a minute.",
      res.status,
    );
  }
  // Only accept a session on Google's upload host, so a surprising response
  // can never point the browser somewhere else.
  const url = new URL(location);
  if (url.protocol !== "https:" || url.hostname !== "www.googleapis.com") {
    throw new YouTubeError("YouTube returned an unexpected upload address.");
  }
  return location;
}

// ---- Video status -----------------------------------------------------------

export type VideoStatus =
  | { found: false }
  | {
      found: true;
      channelId: string | null;
      title: string | null;
      privacyStatus: string | null;
      uploadStatus: string | null;
      /** True once the video plays. */
      playable: boolean;
      /** True if YouTube rejected or failed to process it. */
      failed: boolean;
    };

export async function getVideoStatus(id: string): Promise<VideoStatus> {
  const token = await accessToken();
  const url = `${API}/videos?part=snippet,status,processingDetails&id=${encodeURIComponent(id)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!res.ok) {
    console.error("[youtube] videos.list failed:", res.status);
    throw new YouTubeError("Couldn't check the video on YouTube.", res.status);
  }
  const body = (await res.json()) as {
    items?: Array<{
      snippet?: { channelId?: string; title?: string };
      status?: { privacyStatus?: string; uploadStatus?: string };
      processingDetails?: { processingStatus?: string };
    }>;
  };
  const item = body.items?.[0];
  if (!item) return { found: false };

  const uploadStatus = item.status?.uploadStatus ?? null;
  const processing = item.processingDetails?.processingStatus ?? null;
  const failed =
    uploadStatus === "failed" ||
    uploadStatus === "rejected" ||
    uploadStatus === "deleted" ||
    processing === "failed" ||
    processing === "terminated";
  // processingDetails is only returned to the owner and sometimes lags; a
  // `processed` upload status is the dependable "it plays now" signal.
  const playable = !failed && uploadStatus === "processed";

  return {
    found: true,
    channelId: item.snippet?.channelId ?? null,
    title: item.snippet?.title ?? null,
    privacyStatus: item.status?.privacyStatus ?? null,
    uploadStatus,
    playable,
    failed,
  };
}

// ---- Connecting the channel (admin, once) -----------------------------------

export function buildConnectUrl(opts: {
  redirectUri: string;
  state: string;
}): string {
  const clientId = env("YOUTUBE_OAUTH_CLIENT_ID");
  if (!clientId) throw new YouTubeError("YOUTUBE_OAUTH_CLIENT_ID isn't set.");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: YOUTUBE_SCOPES.join(" "),
    // offline + consent: Google only issues a refresh token on a fresh consent.
    access_type: "offline",
    prompt: "consent select_account",
    include_granted_scopes: "false",
    state: opts.state,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

/**
 * Exchange the authorization code, then check WHICH channel granted it. The
 * refresh token is returned only when that channel is the configured family
 * channel (PRD 41: "verifies the authorized channel ID matches the configured
 * family channel before storing anything").
 */
export async function exchangeConnectCode(opts: {
  code: string;
  redirectUri: string;
}): Promise<
  | { ok: true; refreshToken: string; channelId: string; channelTitle: string }
  | { ok: false; reason: string }
> {
  const clientId = env("YOUTUBE_OAUTH_CLIENT_ID");
  const clientSecret = env("YOUTUBE_OAUTH_CLIENT_SECRET");
  const expected = env("YOUTUBE_CHANNEL_ID");
  if (!clientId || !clientSecret || !expected) {
    return { ok: false, reason: "The YouTube settings aren't complete on this deployment." };
  }

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: opts.code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: "authorization_code",
    }),
    cache: "no-store",
  });
  const tokens = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    error?: string;
  };
  if (!res.ok || !tokens.access_token) {
    console.error("[youtube] code exchange failed:", res.status, tokens.error);
    return { ok: false, reason: "Google didn't accept the sign-in. Please start again." };
  }

  const channel = await mineChannel(tokens.access_token);
  if (!channel) {
    return {
      ok: false,
      reason: "That Google account has no YouTube channel. Choose the Mathieson Family channel when Google asks.",
    };
  }
  if (channel.id !== expected) {
    // Best effort: give back the grant we won't use.
    await revokeToken(tokens.refresh_token ?? tokens.access_token);
    return {
      ok: false,
      reason: `That was the "${channel.title}" channel, not the family channel. Nothing was saved. Start again and pick the Mathieson Family channel.`,
    };
  }
  if (!tokens.refresh_token) {
    return {
      ok: false,
      reason: "Google didn't issue a long-lived token. Remove the site's access in the Google account's security settings, then connect again.",
    };
  }
  return {
    ok: true,
    refreshToken: tokens.refresh_token,
    channelId: channel.id,
    channelTitle: channel.title,
  };
}

/** The channel the stored token belongs to, for the admin status line. */
export async function connectedChannel(): Promise<{ id: string; title: string } | null> {
  return mineChannel(await accessToken());
}

async function mineChannel(token: string): Promise<{ id: string; title: string } | null> {
  const res = await fetch(`${API}/channels?part=snippet&mine=true`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!res.ok) {
    console.error("[youtube] channels.list failed:", res.status);
    return null;
  }
  const body = (await res.json()) as {
    items?: Array<{ id: string; snippet?: { title?: string } }>;
  };
  const item = body.items?.[0];
  return item ? { id: item.id, title: item.snippet?.title ?? item.id } : null;
}

async function revokeToken(token: string): Promise<void> {
  try {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
      method: "POST",
      cache: "no-store",
    });
  } catch {
    // Best effort only.
  }
}
