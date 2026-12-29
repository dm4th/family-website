"use server";

/**
 * How-To Videos: the gated write path (PRD 41, slice 1).
 *
 * A pasted link is saved by the database's own rules, which a member's agent
 * shares (PRD 47 s2, src/lib/property-changes.ts). The rest: authenticate, refuse
 * guests (RLS refuses them too), validate, write, `recordRevision`. Three things
 * are particular to videos:
 *
 *   * Site uploads. `startVideoUpload` opens a resumable upload session on the
 *     family YouTube channel with the server-held token and hands the browser
 *     ONLY the one-time session URI. The browser sends the file straight to
 *     YouTube. `finishVideoUpload` then checks with YouTube that the reported
 *     video really is on the family channel before linking it.
 *   * Unlinking, not deleting. "Remove" deletes our row; the video stays on the
 *     channel for a manager to delete in YouTube Studio (PRD 41: no delete
 *     permission needed).
 *   * Steps (slice 2). Suggested by Claude or typed, always a draft until a person
 *     approves exactly what they were shown. The database decides what counts as
 *     approved (20270101000001) and writes the history.
 */

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { createClient } from "@/lib/supabase/server";
import { resolveViewer } from "@/lib/guest";
import { saveChange } from "@/lib/property-changes";
import { recordRevision } from "@/lib/revisions";
import { suggestSteps } from "@/lib/videos/suggest-steps";
import { tidySteps, type ReviewNote, type VideoSteps } from "@/lib/videos/steps";
import {
  MAX_UPLOAD_BYTES,
  UPLOADS_PER_DAY,
  isYouTubeId,
  parseYouTubeId,
} from "@/lib/youtube/ids";
import {
  YouTubeError,
  expectedChannelId,
  getVideoStatus,
  openResumableUpload,
  youTubeUploadConfigured,
} from "@/lib/youtube/channel";

export type VideoFormState =
  | { status: "idle" }
  | { status: "saved"; message: string }
  | { status: "error"; message: string };

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 5000;
const TRANSCRIPT_MAX = 200_000;

function readText(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

function revalidateVideos(slug: string) {
  revalidatePath(`/properties/${slug}`);
}

/**
 * Active, non-guest member. RLS's restrictive is_active() policy already stops
 * a deactivated account writing rows, but minting a YouTube upload session
 * touches no table, so it has to be checked here explicitly.
 */
async function requireMember(): Promise<
  | { ok: true; userId: string; supabase: Awaited<ReturnType<typeof createClient>> }
  | { ok: false; message: string }
> {
  const viewer = await resolveViewer();
  if (!viewer) return { ok: false, message: "Please sign in again." };
  if (viewer.isGuest) {
    return { ok: false, message: "Guests can't add or change videos." };
  }
  const supabase = await createClient();
  const { data: active } = await supabase.rpc("is_active");
  if (active !== true) {
    return { ok: false, message: "This account isn't active." };
  }
  return { ok: true, userId: viewer.userId, supabase };
}

function readTitleAndDescription(
  formData: FormData,
): { title: string; description: string | null } | { error: string } {
  return validateFields(readText(formData, "title"), readText(formData, "description"));
}

function validateFields(
  rawTitle: string | null,
  rawDescription: string | null,
): { title: string; description: string | null } | { error: string } {
  const title = rawTitle?.trim() || null;
  if (!title) return { error: "Give the video a short title, like \"Cleaning the grill\"." };
  if (title.length > TITLE_MAX) {
    return { error: `Please keep the title under ${TITLE_MAX} characters.` };
  }
  const description = rawDescription?.trim() || null;
  if (description && description.length > DESCRIPTION_MAX) {
    return { error: "That description is too long. Please shorten it." };
  }
  return { title, description };
}

/** New videos go to the end of the list. */
async function nextSortOrder(
  supabase: Awaited<ReturnType<typeof createClient>>,
  propertyId: string,
): Promise<number> {
  const { data } = await supabase
    .from("property_videos")
    .select("sort_order")
    .eq("property_id", propertyId)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  return ((data?.sort_order as number | undefined) ?? -1) + 1;
}

/** A clip just uploaded to the family channel, onto the page. */
async function insertVideo(opts: {
  supabase: Awaited<ReturnType<typeof createClient>>;
  userId: string;
  propertyId: string;
  youtubeId: string;
  title: string;
  description: string | null;
  processingStatus: "processing" | "ready";
}): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
  const sortOrder = await nextSortOrder(opts.supabase, opts.propertyId);
  const row = {
    property_id: opts.propertyId,
    youtube_id: opts.youtubeId,
    title: opts.title,
    description: opts.description,
    sort_order: sortOrder,
    processing_status: opts.processingStatus,
    added_by: opts.userId,
    updated_by: opts.userId,
  };
  const { data, error } = await opts.supabase
    .from("property_videos")
    .insert(row)
    .select("id")
    .single();
  if (error || !data) {
    if (error?.code === "23505") {
      return { ok: false, message: "That video is already on this page." };
    }
    return { ok: false, message: "Couldn't save the video. Please try again." };
  }
  await recordRevision({
    entityType: "property_video",
    entityId: data.id,
    changedBy: opts.userId,
    before: {},
    after: {
      youtube_id: opts.youtubeId,
      title: opts.title,
      description: opts.description,
    },
  });
  return { ok: true, id: data.id };
}

// ---- Paste a link -----------------------------------------------------------

export async function addVideoByLink(
  propertyId: string,
  propertySlug: string,
  _prev: VideoFormState,
  formData: FormData,
): Promise<VideoFormState> {
  const member = await requireMember();
  if (!member.ok) return { status: "error", message: member.message };

  const link = readText(formData, "link") ?? "";
  const youtubeId = parseYouTubeId(link);
  if (!youtubeId) {
    return {
      status: "error",
      message: "That doesn't look like a YouTube video link. Copy it from the Share button on YouTube.",
    };
  }
  const title = readText(formData, "title");
  const saved = await saveChange(
    member.supabase,
    "add_property_video",
    {
      property_id: propertyId,
      youtube_id: youtubeId,
      title,
      description: readText(formData, "description"),
    },
    "Couldn't save the video. Please try again.",
  );
  if (!saved.ok) return { status: "error", message: saved.message };

  revalidateVideos(propertySlug);
  return { status: "saved", message: `Added "${title}".` };
}

// ---- Upload through the site --------------------------------------------------

export type StartUploadResult =
  | { ok: true; uploadId: string; sessionUri: string }
  | { ok: false; message: string };

export async function startVideoUpload(
  propertyId: string,
  input: {
    title: string;
    description: string | null;
    fileSize: number;
    mimeType: string;
  },
): Promise<StartUploadResult> {
  if (!youTubeUploadConfigured()) {
    return { ok: false, message: "Uploading isn't set up on this site yet. Paste a YouTube link instead." };
  }
  const member = await requireMember();
  if (!member.ok) return member;
  const { supabase, userId } = member;

  const fields = validateFields(input.title, input.description);
  if ("error" in fields) return { ok: false, message: fields.error };
  const { title, description } = fields;
  if (!Number.isFinite(input.fileSize) || input.fileSize <= 0) {
    return { ok: false, message: "That file looks empty." };
  }
  if (input.fileSize > MAX_UPLOAD_BYTES) {
    return { ok: false, message: "That file is over 4 GB. Record at 1080p, or keep the clip shorter." };
  }
  if (!/^video\/[a-z0-9.+-]+$/i.test(input.mimeType)) {
    return { ok: false, message: "That file isn't a video." };
  }

  // The property must exist and be visible to this member.
  const { data: property } = await supabase
    .from("properties")
    .select("id")
    .eq("id", propertyId)
    .maybeSingle();
  if (!property) return { ok: false, message: "Property not found." };

  // Per-user daily limit, counted from the audit table (abandoned uploads count).
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count } = await supabase
    .from("property_video_uploads")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .gte("started_at", since);
  if ((count ?? 0) >= UPLOADS_PER_DAY) {
    return {
      ok: false,
      message: `You've started ${UPLOADS_PER_DAY} uploads in the last day, which is the daily limit. Please try again tomorrow.`,
    };
  }

  // Audit row first, so it exists even if the session is never used.
  const { data: audit, error: auditErr } = await supabase
    .from("property_video_uploads")
    .insert({
      user_id: userId,
      property_id: propertyId,
      title,
      file_size: input.fileSize,
    })
    .select("id")
    .single();
  if (auditErr || !audit) {
    return { ok: false, message: "Couldn't start the upload. Please try again." };
  }

  // Google ties CORS on the session URI to the Origin that opened it, so use
  // the browser's own origin (www vs apex matters), falling back to the
  // configured site URL.
  const h = await headers();
  const origin =
    h.get("origin") ??
    process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ??
    `https://${h.get("host")}`;

  try {
    const sessionUri = await openResumableUpload({
      title,
      description: description ?? "",
      fileSize: input.fileSize,
      mimeType: input.mimeType,
      origin,
    });
    // The session URI goes to this browser only. It is never logged or stored.
    return { ok: true, uploadId: audit.id, sessionUri };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof YouTubeError ? err.message : "Couldn't start the upload. Please try again.",
    };
  }
}

export async function finishVideoUpload(
  propertyId: string,
  propertySlug: string,
  input: {
    uploadId: string;
    youtubeId: string;
    title: string;
    description: string | null;
  },
): Promise<VideoFormState> {
  const member = await requireMember();
  if (!member.ok) return { status: "error", message: member.message };
  const { supabase, userId } = member;

  if (!isYouTubeId(input.youtubeId)) {
    return { status: "error", message: "YouTube returned an unexpected answer." };
  }

  // The upload must be one this member started (RLS shows only their own rows).
  const { data: audit } = await supabase
    .from("property_video_uploads")
    .select("id, property_id, title, youtube_id")
    .eq("id", input.uploadId)
    .eq("user_id", userId)
    .maybeSingle();
  if (!audit || audit.property_id !== propertyId) {
    return { status: "error", message: "That upload wasn't found." };
  }
  // One audit row links exactly one video: a row already completed can't be
  // reused to link another family-channel video.
  if (audit.youtube_id) {
    return { status: "error", message: "That upload has already been added." };
  }

  // Confirm with YouTube that this video exists on the FAMILY channel, so a
  // browser can't link an arbitrary video and call it an upload.
  let processingStatus: "processing" | "ready" = "processing";
  try {
    const status = await getVideoStatus(input.youtubeId);
    if (!status.found || status.channelId !== expectedChannelId()) {
      return { status: "error", message: "YouTube couldn't find that upload on the family channel." };
    }
    if (status.playable) processingStatus = "ready";
  } catch (err) {
    return {
      status: "error",
      message: err instanceof YouTubeError ? err.message : "Couldn't check the upload with YouTube.",
    };
  }

  const fields = validateFields(input.title, input.description);
  if ("error" in fields) return { status: "error", message: fields.error };

  // Claim the audit row. `is(youtube_id, null)` makes this the race-safe
  // check: if two requests finish the same upload, only one updates a row.
  const { data: claimed } = await supabase
    .from("property_video_uploads")
    .update({ youtube_id: input.youtubeId, completed_at: new Date().toISOString() })
    .eq("id", audit.id)
    .is("youtube_id", null)
    .select("id");
  if (!claimed || claimed.length !== 1) {
    return { status: "error", message: "That upload has already been added." };
  }

  const saved = await insertVideo({
    supabase,
    userId,
    propertyId,
    youtubeId: input.youtubeId,
    ...fields,
    processingStatus,
  });
  if (!saved.ok) return { status: "error", message: saved.message };

  revalidateVideos(propertySlug);
  return {
    status: "saved",
    message:
      processingStatus === "ready"
        ? `Uploaded "${fields.title}".`
        : `Uploaded "${fields.title}". YouTube is processing it, which usually takes a few minutes.`,
  };
}

/**
 * Ask YouTube whether a processing video plays yet, and record it when it
 * does. Called by the page while a "Processing on YouTube…" tile is showing.
 */
export async function refreshVideoProcessing(
  videoId: string,
  propertySlug: string,
): Promise<{ status: "processing" | "ready" | "failed" }> {
  const member = await requireMember();
  if (!member.ok) return { status: "processing" };
  const { supabase, userId } = member;

  const { data: video } = await supabase
    .from("property_videos")
    .select("id, youtube_id, processing_status")
    .eq("id", videoId)
    .maybeSingle();
  if (!video) return { status: "processing" };
  if (video.processing_status !== "processing") {
    return { status: video.processing_status as "ready" | "failed" };
  }
  if (!youTubeUploadConfigured()) return { status: "processing" };

  let next: "processing" | "ready" | "failed" = "processing";
  try {
    const status = await getVideoStatus(video.youtube_id as string);
    if (!status.found || status.failed) next = "failed";
    else if (status.playable) next = "ready";
  } catch {
    return { status: "processing" };
  }

  if (next !== "processing") {
    await supabase
      .from("property_videos")
      .update({ processing_status: next, updated_by: userId })
      .eq("id", videoId)
      .eq("processing_status", "processing");
    revalidateVideos(propertySlug);
  }
  return { status: next };
}

// ---- Edit, reorder, transcript, remove ---------------------------------------

export async function updateVideo(
  videoId: string,
  propertySlug: string,
  _prev: VideoFormState,
  formData: FormData,
): Promise<VideoFormState> {
  const member = await requireMember();
  if (!member.ok) return { status: "error", message: member.message };
  const { supabase, userId } = member;

  const fields = readTitleAndDescription(formData);
  if ("error" in fields) return { status: "error", message: fields.error };

  const { data: current } = await supabase
    .from("property_videos")
    .select("title, description")
    .eq("id", videoId)
    .maybeSingle();
  if (!current) return { status: "error", message: "Video not found." };

  const { error } = await supabase
    .from("property_videos")
    .update({ ...fields, updated_by: userId })
    .eq("id", videoId);
  if (error) return { status: "error", message: "Couldn't save your changes." };

  await recordRevision({
    entityType: "property_video",
    entityId: videoId,
    changedBy: userId,
    before: current,
    after: fields,
  });
  revalidateVideos(propertySlug);
  return { status: "saved", message: "Saved." };
}

/**
 * Swap a video with its neighbour. Buttons rather than drag-and-drop: they work
 * the same with a mouse, a finger and a keyboard (PRD 29).
 */
export async function moveVideo(
  videoId: string,
  propertySlug: string,
  direction: "up" | "down",
): Promise<void> {
  const member = await requireMember();
  if (!member.ok) throw new Error(member.message);
  const { supabase, userId } = member;

  const { data: video } = await supabase
    .from("property_videos")
    .select("id, property_id")
    .eq("id", videoId)
    .maybeSingle();
  if (!video) throw new Error("Video not found.");

  const { data: all } = await supabase
    .from("property_videos")
    .select("id, sort_order")
    .eq("property_id", video.property_id)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  const list = all ?? [];
  const i = list.findIndex((v) => v.id === videoId);
  const j = direction === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= list.length) return;

  // Rewrite the whole order as 0..n-1 with the pair swapped. Lists are a
  // handful of rows, and this also heals any ties left by older rows.
  const order = list.map((v) => v.id as string);
  [order[i], order[j]] = [order[j], order[i]];
  for (let k = 0; k < order.length; k++) {
    const before = list.find((v) => v.id === order[k])?.sort_order;
    if (before === k) continue;
    const { error } = await supabase
      .from("property_videos")
      .update({ sort_order: k, updated_by: userId })
      .eq("id", order[k]);
    if (error) throw new Error("Couldn't reorder the videos.");
  }
  revalidateVideos(propertySlug);
}

export async function saveVideoTranscript(
  videoId: string,
  propertySlug: string,
  _prev: VideoFormState,
  formData: FormData,
): Promise<VideoFormState> {
  const member = await requireMember();
  if (!member.ok) return { status: "error", message: member.message };
  const { supabase, userId } = member;

  // A form sends each line break as two characters.
  const transcript = readText(formData, "transcript")?.replace(/\r\n?/g, "\n") ?? null;
  if (transcript && transcript.length > TRANSCRIPT_MAX) {
    return { status: "error", message: "That transcript is too long to save." };
  }

  const { data: current } = await supabase
    .from("property_videos")
    .select("transcript")
    .eq("id", videoId)
    .maybeSingle();
  if (!current) return { status: "error", message: "Video not found." };

  const { error } = await supabase
    .from("property_videos")
    .update({
      transcript,
      transcript_source: transcript ? "manual" : null,
      updated_by: userId,
    })
    .eq("id", videoId);
  if (error) return { status: "error", message: "Couldn't save the transcript." };

  // The diff records only the length, not the text: a transcript can be long,
  // and the revision log is for "who changed what", not a second copy.
  await recordRevision({
    entityType: "property_video",
    entityId: videoId,
    changedBy: userId,
    before: { transcript_chars: current.transcript?.length ?? 0 },
    after: { transcript_chars: transcript?.length ?? 0 },
  });
  revalidateVideos(propertySlug);
  return {
    status: "saved",
    message: transcript ? "Transcript saved." : "Transcript removed.",
  };
}

/** Save steps through the database's rule. `was` is what the person had in front of them. */
async function storeSteps(
  supabase: Awaited<ReturnType<typeof createClient>>,
  videoId: string,
  was: VideoSteps,
  content: VideoSteps,
  approve: boolean,
  notes: ReviewNote[] | null,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const { data, error } = await supabase.rpc("save_video_steps", {
    p_video: videoId,
    p_was: was,
    p_new: content,
    p_approve: approve,
    p_notes: notes,
  });
  if (error || !data) {
    console.error("[videos] save_video_steps failed", error?.code, error?.message);
    return { ok: false, message: "Couldn't save the steps. Please try again." };
  }
  return data as { ok: true } | { ok: false; message: string };
}

/** Ask Claude for steps from the transcript, and keep them as a draft. */
export async function suggestVideoSteps(
  videoId: string,
  propertySlug: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const member = await requireMember();
  if (!member.ok) return member;
  const { supabase } = member;

  const { data: video } = await supabase
    .from("property_videos")
    .select("title, transcript, draft:property_video_drafts(summary, steps, timing_tags, equipment)")
    .eq("id", videoId)
    .maybeSingle();
  if (!video) return { ok: false, message: "Video not found." };
  if (!video.transcript) {
    return { ok: false, message: "Add the transcript first. The steps come from it." };
  }
  const suggestion = await suggestSteps(video.title as string, video.transcript as string);
  if (!suggestion.ok) return suggestion;

  // It takes a while: if someone wrote steps meanwhile, theirs stay.
  const was = (video.draft as unknown as VideoSteps | null) ?? {
    summary: null,
    steps: [],
    timing_tags: [],
    equipment: [],
  };
  const saved = await storeSteps(supabase, videoId, was, suggestion.content, false, suggestion.notes);
  if (saved.ok) revalidateVideos(propertySlug);
  return saved;
}

/** Approve the steps as shown, changing nothing. */
export async function approveVideoSteps(
  videoId: string,
  propertySlug: string,
  shown: VideoSteps,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const member = await requireMember();
  if (!member.ok) return member;
  const saved = await storeSteps(member.supabase, videoId, shown, shown, true, null);
  if (saved.ok) revalidateVideos(propertySlug);
  return saved;
}

/** Save what someone typed, as a draft or approved in their name. */
export async function saveVideoSteps(
  videoId: string,
  propertySlug: string,
  was: VideoSteps,
  _prev: VideoFormState,
  formData: FormData,
): Promise<VideoFormState> {
  const member = await requireMember();
  if (!member.ok) return { status: "error", message: member.message };

  const tidied = tidySteps({
    summary: readText(formData, "summary") ?? "",
    steps: readText(formData, "steps") ?? "",
    timingTags: formData.getAll("timing").filter((t) => typeof t === "string"),
    equipment: readText(formData, "equipment") ?? "",
  });
  if (!tidied.ok) return { status: "error", message: tidied.message };
  const approve = formData.get("then") === "approve";

  const saved = await storeSteps(member.supabase, videoId, was, tidied.steps, approve, null);
  if (!saved.ok) return { status: "error", message: saved.message };
  revalidateVideos(propertySlug);
  return { status: "saved", message: approve ? "Steps approved." : "Draft saved." };
}

export async function removeVideo(
  videoId: string,
  propertySlug: string,
): Promise<void> {
  const member = await requireMember();
  if (!member.ok) throw new Error(member.message);
  const { supabase, userId } = member;

  const { data: current } = await supabase
    .from("property_videos")
    .select("youtube_id, title")
    .eq("id", videoId)
    .maybeSingle();
  if (!current) throw new Error("Video not found.");

  // RLS decides who may delete (the adder, property admins, site admins). A
  // refused delete affects zero rows rather than erroring, so check the count.
  const { data: deleted, error } = await supabase
    .from("property_videos")
    .delete()
    .eq("id", videoId)
    .select("id");
  if (error) throw new Error("Couldn't remove the video.");
  if (!deleted || deleted.length === 0) {
    throw new Error("Only the person who added this video, or an admin, can remove it.");
  }

  await recordRevision({
    entityType: "property_video",
    entityId: videoId,
    changedBy: userId,
    before: current,
    after: {},
  });
  revalidateVideos(propertySlug);
}
