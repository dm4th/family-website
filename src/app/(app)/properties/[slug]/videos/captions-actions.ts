"use server";

/**
 * Fetch a transcript from YouTube's captions (PRD 41 s2b), for a video on the
 * family channel that has none. The page asks when a member visits, and a button
 * asks again.
 *
 * The browser names one of our videos and nothing else. Which YouTube video that
 * is, whether it's on the family channel, and whether it's time to ask are all
 * decided here. The database keeps captions from replacing a person's words.
 */

import { revalidatePath } from "next/cache";
import { after } from "next/server";

import { recordRevision } from "@/lib/revisions";
import { captionText, captionsDue, needsReview, pickTrack, wantsCaptions, type CaptionsRow } from "@/lib/videos/captions";
import { TRANSCRIPT_MAX } from "@/lib/videos/steps";
import { suggestionsConfigured } from "@/lib/videos/suggest-steps";
import {
  YouTubeError,
  captionsAllowed,
  downloadCaptionTrack,
  expectedChannelId,
  getVideoStatus,
  listCaptionTracks,
} from "@/lib/youtube/channel";
import { suggestVideoSteps } from "./actions";
import { requireMember } from "./member";

export type CaptionsResult =
  | { status: "saved" | "waiting" | "other_channel" | "off" | "not_now" }
  /** `text` comes only when a person asked for it, to look over and save themselves. */
  | { status: "review"; text?: string }
  | { status: "error"; message: string };

export async function fetchVideoCaptions(
  videoId: string,
  propertySlug: string,
  byHand: boolean,
): Promise<CaptionsResult> {
  const member = await requireMember();
  if (!member.ok) return { status: "error", message: member.message };
  const { supabase, userId } = member;

  const { data } = await supabase
    .from("property_videos")
    .select(
      "youtube_id, transcript, transcript_source, processing_status, captions_status, captions_checks, captions_checked_at, draft:property_video_drafts(video_id)",
    )
    .eq("id", videoId)
    .maybeSingle();
  if (!data) return { status: "error", message: "Video not found." };
  const video = data as unknown as CaptionsRow & { youtube_id: string; draft: object | null };
  if (!wantsCaptions(video)) return { status: "not_now" };
  if (video.captions_status === "other_channel") return { status: "other_channel" };
  if (!captionsDue(video, byHand === true)) {
    return byHand === true
      ? { status: "error", message: "YouTube was checked a few minutes ago. Please try again a little later." }
      : { status: "not_now" };
  }

  try {
    if (!(await captionsAllowed())) return { status: "off" };

    // Count this check before making it. If two people ask at once, one does.
    const { data: claimed } = await supabase
      .from("property_videos")
      .update({
        captions_checks: Math.min(video.captions_checks + 1, 1000),
        captions_checked_at: new Date().toISOString(),
        captions_status: video.captions_status ?? "waiting",
      })
      .eq("id", videoId)
      .eq("captions_checks", video.captions_checks)
      .is("transcript", null)
      .is("transcript_source", null)
      .select("id");
    if (claimed?.length !== 1) return { status: "not_now" };
    const found = async (status: "waiting" | "review" | "other_channel") => {
      await supabase.from("property_videos").update({ captions_status: status }).eq("id", videoId);
      return { status };
    };

    const onYouTube = await getVideoStatus(video.youtube_id);
    if (onYouTube.found && onYouTube.channelId !== expectedChannelId()) return await found("other_channel");
    // The channel's token can read a private video. Whoever has the link can't, so
    // its words don't belong on the site.
    if (!onYouTube.found || !["unlisted", "public"].includes(onYouTube.privacyStatus ?? "")) {
      const waiting = await found("waiting");
      return byHand === true
        ? { status: "error", message: "This video can't be watched by link on YouTube, so its captions weren't fetched." }
        : waiting;
    }
    const track = pickTrack(await listCaptionTracks(video.youtube_id));
    if (!track) return await found("waiting");
    const text = captionText(await downloadCaptionTrack(track.id));
    if (!text) return await found("waiting");
    if (text.length > TRANSCRIPT_MAX) {
      return { status: "error", message: "Those captions are too long to save." };
    }
    // Guests and agents read a transcript as soon as it's saved, so a person
    // looks first at one that seems to have a code or an address in it.
    if (needsReview(text)) {
      const review = await found("review");
      return byHand === true ? { ...review, status: "review", text } : { status: "review" };
    }

    const { data: saved, error } = await supabase
      .from("property_videos")
      .update({ transcript: text, transcript_source: "auto", captions_status: null })
      .eq("id", videoId)
      .is("transcript", null)
      .is("transcript_source", null)
      .select("id");
    if (error) return { status: "error", message: "Couldn't save the transcript." };
    if (saved.length !== 1) return { status: "not_now" };
    await recordRevision({
      entityType: "property_video",
      entityId: videoId,
      changedBy: userId,
      before: { transcript_chars: 0, transcript_source: null },
      after: { transcript_chars: text.length, transcript_source: "auto" },
    });
    // A draft for a person to check, unless someone has started one.
    if (suggestionsConfigured() && !video.draft) {
      after(async () => {
        await suggestVideoSteps(videoId, propertySlug);
      });
    }
    revalidatePath(`/properties/${propertySlug}`);
    return { status: "saved" };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof YouTubeError ? err.message : "Couldn't get the captions. Please try again later.",
    };
  }
}
