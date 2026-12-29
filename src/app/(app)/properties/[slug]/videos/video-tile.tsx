"use client";

/**
 * One how-to video on the property page (PRD 41).
 *
 * The player is click-to-load: until someone presses play, the page shows only
 * YouTube's thumbnail image, so nobody's browser talks to the player (or loads
 * its scripts) just by opening the property page. Pressing play swaps in a
 * privacy-enhanced youtube-nocookie.com embed in the same frame.
 */

import { useActionState, useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import {
  youTubeEmbedUrl,
  youTubeThumbnailUrl,
  youTubeWatchUrl,
} from "@/lib/youtube/ids";
import {
  moveVideo,
  refreshVideoProcessing,
  removeVideo,
  saveVideoTranscript,
  updateVideo,
  type VideoFormState,
} from "./actions";

import { fetchVideoCaptions } from "./captions-actions";
import type { CaptionsStatus } from "@/lib/db/schema";
import { VideoSteps, type VideoStepsData } from "./video-steps";

export type VideoTileData = {
  id: string;
  youtubeId: string;
  title: string;
  description: string | null;
  processingStatus: "processing" | "ready" | "failed";
  transcript: string | null;
  /** The transcript is YouTube's captions, as fetched. */
  fromCaptions: boolean;
  /** For members, when the site could fetch the missing transcript. */
  captions: {
    checkNow: boolean;
    status: CaptionsStatus | null;
    stillChecking: boolean;
  } | null;
  /** Null for a guest when nothing is approved. */
  steps: VideoStepsData | null;
};

export function VideoTile({
  video,
  propertySlug,
  descriptionNode,
  canEdit,
  canSuggest,
  canRemove,
  isFirst,
  isLast,
}: {
  video: VideoTileData;
  propertySlug: string;
  /** The description, rendered as Markdown on the server. */
  descriptionNode: React.ReactNode;
  /** Members (not guests) can edit, reorder and paste transcripts. */
  canEdit: boolean;
  /** Claude can suggest steps here (the site has a key for it). */
  canSuggest: boolean;
  /** The adder, property admins and site admins can remove. */
  canRemove: boolean;
  isFirst: boolean;
  isLast: boolean;
}) {
  const router = useRouter();
  const [playing, setPlaying] = useState(false);
  const [editing, setEditing] = useState(false);
  // What the processing poll learned, until the refreshed props catch up.
  const [polled, setPolled] = useState<VideoTileData["processingStatus"] | null>(null);
  const status = polled ?? video.processingStatus;
  const [moving, startMove] = useTransition();

  // While YouTube is still processing a fresh upload, check back every 20s.
  // Only members can trigger the check; guests just see the processing note.
  useEffect(() => {
    if (status !== "processing" || !canEdit) return;
    let cancelled = false;
    const tick = async () => {
      const next = await refreshVideoProcessing(video.id, propertySlug);
      if (cancelled) return;
      if (next.status !== "processing") {
        setPolled(next.status);
        router.refresh();
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 20_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [status, canEdit, video.id, propertySlug, router]);

  function move(direction: "up" | "down") {
    startMove(async () => {
      try {
        await moveVideo(video.id, propertySlug, direction);
        router.refresh();
      } catch (err) {
        toast.error("Couldn't move the video", {
          description: err instanceof Error ? err.message : undefined,
        });
      }
    });
  }

  return (
    <article className="flex flex-col gap-3">
      <div className="relative aspect-video overflow-hidden rounded-md bg-surface-sunken ring-1 ring-border">
        {status === "ready" && playing ? (
          <iframe
            src={youTubeEmbedUrl(video.youtubeId, { autoplay: true })}
            title={video.title}
            className="absolute inset-0 h-full w-full"
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : status === "ready" ? (
          <button
            type="button"
            onClick={() => setPlaying(true)}
            className="group absolute inset-0 h-full w-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`Play ${video.title}`}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={youTubeThumbnailUrl(video.youtubeId)}
              alt=""
              className="absolute inset-0 h-full w-full object-cover"
              loading="lazy"
              decoding="async"
              // A thumbnail that can't load falls back to the plain panel. The
              // ref catches a failure that happened before hydration, when
              // onError wasn't attached yet.
              ref={(el) => {
                if (el && el.complete && el.naturalWidth === 0) el.style.display = "none";
              }}
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
            />
            <span className="absolute inset-0 flex items-center justify-center">
              <span className="flex h-14 items-center gap-2 rounded-full bg-black/70 px-5 text-sm font-medium text-white shadow-panel transition group-hover:bg-black/85">
                <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5 fill-current">
                  <path d="M8 5v14l11-7z" />
                </svg>
                Play
              </span>
            </span>
          </button>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center">
            <p className="text-sm text-foreground">
              {status === "processing"
                ? "Processing on YouTube…"
                : "YouTube couldn't process this video."}
            </p>
            <p className="text-xs text-foreground-subtle">
              {status === "processing"
                ? "This usually takes a few minutes. It will appear here when it's ready."
                : "Remove it and try uploading again, or check YouTube Studio."}
            </p>
          </div>
        )}
      </div>

      {editing ? (
        <EditForm
          video={video}
          propertySlug={propertySlug}
          onDone={() => setEditing(false)}
        />
      ) : (
        <div className="flex flex-col gap-1.5">
          <h3 className="font-sans text-base font-medium leading-snug text-foreground">
            {video.title}
          </h3>
          {descriptionNode}
        </div>
      )}

      {video.steps && (
        <VideoSteps
          videoId={video.id}
          title={video.title}
          data={video.steps}
          propertySlug={propertySlug}
          hasTranscript={video.transcript !== null}
          canEdit={canEdit}
          canSuggest={canSuggest}
        />
      )}

      <TranscriptBlock
        video={video}
        propertySlug={propertySlug}
        canEdit={canEdit}
      />

      <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
        {status === "ready" && (
          <Button asChild variant="ghost" size="sm">
            <a href={youTubeWatchUrl(video.youtubeId)} target="_blank" rel="noreferrer">
              Open on YouTube
            </a>
          </Button>
        )}
        {canEdit && !editing && (
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
            Edit
          </Button>
        )}
        {canEdit && !isFirst && (
          <Button
            variant="ghost"
            size="sm"
            disabled={moving}
            onClick={() => move("up")}
            aria-label={`Move ${video.title} earlier`}
          >
            Move Up
          </Button>
        )}
        {canEdit && !isLast && (
          <Button
            variant="ghost"
            size="sm"
            disabled={moving}
            onClick={() => move("down")}
            aria-label={`Move ${video.title} later`}
          >
            Move Down
          </Button>
        )}
        {canRemove && (
          <ConfirmButton
            destructive
            title="Remove this video from the page?"
            description="It will stay on the family YouTube channel. A channel manager can delete it there in YouTube Studio."
            confirmLabel="Remove"
            pendingLabel="Removing…"
            successMessage="Video removed from the page."
            errorTitle="Couldn't remove the video"
            onConfirm={async () => {
              await removeVideo(video.id, propertySlug);
              router.refresh();
            }}
          >
            Remove
          </ConfirmButton>
        )}
      </div>
    </article>
  );
}

function EditForm({
  video,
  propertySlug,
  onDone,
}: {
  video: VideoTileData;
  propertySlug: string;
  onDone: () => void;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState<VideoFormState, FormData>(
    async (prev, formData) => {
      const result = await updateVideo(video.id, propertySlug, prev, formData);
      if (result.status === "saved") {
        toast.success("Video details saved.");
        router.refresh();
        onDone();
      }
      return result;
    },
    { status: "idle" },
  );

  return (
    <form action={action} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`video-${video.id}-title`}>Title</Label>
        <Input
          id={`video-${video.id}-title`}
          name="title"
          required
          maxLength={200}
          defaultValue={video.title}
          disabled={pending}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`video-${video.id}-description`}>
          A few words about it (optional)
        </Label>
        <Textarea
          id={`video-${video.id}-description`}
          name="description"
          rows={3}
          maxLength={5000}
          defaultValue={video.description ?? ""}
          disabled={pending}
        />
      </div>
      <FormStatus tone={state.status === "error" ? "error" : null}>
        {state.status === "error" ? state.message : null}
      </FormStatus>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onDone} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function captionsMessage({ status, stillChecking }: NonNullable<VideoTileData["captions"]>): string {
  if (status === "other_channel") {
    return "This video isn't on the family channel, so its transcript has to be pasted.";
  }
  if (status === "review") {
    return "YouTube's captions are ready, but something in them sounds like a code or an address. Look them over before they're saved.";
  }
  if (status === "waiting" && !stillChecking) {
    return "YouTube doesn't seem to have captions for this video. You can paste a transcript instead.";
  }
  return status === "waiting"
    ? "YouTube hasn't finished the captions yet. The site checks again when someone visits, or you can paste a transcript."
    : "For videos on the family channel, the site fetches YouTube's captions. You can also paste a transcript.";
}

/**
 * The transcript, readable by everyone who can see the video, with a paste box
 * for members. It works the same for any video, whichever channel it's on.
 */
function TranscriptBlock({
  video,
  propertySlug,
  canEdit,
}: {
  video: VideoTileData;
  propertySlug: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [state, action, pending] = useActionState<VideoFormState, FormData>(
    async (prev, formData) => {
      const result = await saveVideoTranscript(video.id, propertySlug, prev, formData);
      if (result.status === "saved") {
        toast.success(result.message);
        router.refresh();
        setEditing(false);
      }
      return result;
    },
    { status: "idle" },
  );

  // One look at YouTube per visit, if one is due. The server decides.
  const checkNow = canEdit && video.captions?.checkNow === true;
  useEffect(() => {
    if (!checkNow) return;
    let cancelled = false;
    fetchVideoCaptions(video.id, propertySlug, false)
      .then((r) => {
        if (!cancelled && r.status !== "off" && r.status !== "not_now") router.refresh();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [checkNow, video.id, propertySlug, router]);

  const [fetched, setFetched] = useState<string | null>(null);
  const [captionsNote, setCaptionsNote] = useState<string | null>(null);
  const [asking, startAsking] = useTransition();
  function askYouTube() {
    setCaptionsNote(null);
    startAsking(async () => {
      try {
        const r = await fetchVideoCaptions(video.id, propertySlug, true);
        if (r.status === "review" && r.text) setFetched(r.text);
        else if (r.status === "error") setCaptionsNote(r.message);
        else if (r.status === "off") setCaptionsNote("Fetching transcripts isn't set up on this site yet.");
        else {
          if (r.status === "waiting") setCaptionsNote("No captions on YouTube yet.");
          router.refresh();
        }
      } catch {
        setCaptionsNote("That didn't go through. Please try again.");
      }
    });
  }

  if (!video.transcript && !canEdit) return null;

  return (
    <details className="group rounded-md border border-border px-4 py-3 text-sm">
      <summary className="cursor-pointer list-none text-foreground-muted marker:hidden hover:text-foreground">
        <span className="underline-offset-4 group-open:underline">
          {video.transcript ? "Read the Transcript" : "Add a Transcript"}
        </span>
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        {editing || !video.transcript ? (
          canEdit && (
            <form action={action} className="flex flex-col gap-3">
              {video.captions && (
                <div className="flex flex-col items-start gap-2">
                  <p className="text-foreground-muted">
                    {fetched
                      ? "These are YouTube's captions. Take out any codes or addresses, then save."
                      : captionsMessage(video.captions)}
                  </p>
                  {!fetched && video.captions.status !== "other_channel" && (
                    <Button type="button" size="sm" variant="outline" disabled={asking || pending} onClick={askYouTube}>
                      {asking
                        ? "Asking YouTube…"
                        : video.captions.status === "review"
                          ? "Review the Captions"
                          : "Check YouTube Now"}
                    </Button>
                  )}
                  <FormStatus tone={captionsNote ? "error" : null}>{captionsNote}</FormStatus>
                </div>
              )}
              <Label htmlFor={`video-${video.id}-transcript`}>
                {fetched ? "The transcript" : "Paste the transcript"}
              </Label>
              <p className="text-xs text-foreground-subtle">
                On a computer, open the video on YouTube, open its description,
                choose Show transcript, then select and copy the text. Times are
                fine to leave in. Leave out any door codes or addresses: everyone
                who can see this video can read it, and so can their agents.
              </p>
              <Textarea
                id={`video-${video.id}-transcript`}
                name="transcript"
                rows={8}
                key={fetched ? "fetched" : "typed"}
                defaultValue={fetched ?? video.transcript ?? ""}
                disabled={pending}
              />
              <FormStatus tone={state.status === "error" ? "error" : null}>
                {state.status === "error" ? state.message : null}
              </FormStatus>
              <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={pending}>
                  {pending ? "Saving…" : "Save Transcript"}
                </Button>
                {video.transcript && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditing(false)}
                    disabled={pending}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </form>
          )
        ) : (
          <>
            <p className="max-h-80 overflow-y-auto whitespace-pre-wrap leading-relaxed text-foreground-muted">
              {video.transcript}
            </p>
            {video.fromCaptions && (
              <p className="text-xs text-foreground-subtle">
                From YouTube&apos;s captions, so some words may be wrong.
              </p>
            )}
            {canEdit && (
              <div>
                <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                  Edit Transcript
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
}
