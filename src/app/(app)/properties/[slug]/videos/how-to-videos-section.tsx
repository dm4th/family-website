import { createClient } from "@/lib/supabase/server";
import { fetchPropertyVideos } from "@/lib/properties";
import { Markdown } from "@/components/markdown";
import { SectionRule } from "@/components/shell";
import { VISIT_CHECKS_MAX, captionsDue, wantsCaptions, type CaptionsRow } from "@/lib/videos/captions";
import type { CaptionsStatus } from "@/lib/db/schema";
import { youTubeUploadConfigured } from "@/lib/youtube/channel";
import { readNotes, warningsFor, type VideoSteps } from "@/lib/videos/steps";
import { suggestionsConfigured } from "@/lib/videos/suggest-steps";
import { AddVideoSheet } from "./add-video-sheet";
import { VideoTile, type VideoTileData } from "./video-tile";

/**
 * How-To Videos on the property page (PRD 41).
 *
 * Guests granted the property see the videos (RLS returns them); with nothing
 * on file they see no section at all. Members always see it, so the Add button
 * has a home on an empty page.
 */
export async function HowToVideosSection({
  propertyId,
  propertySlug,
  isGuest,
  canManage,
  currentUserId,
}: {
  propertyId: string;
  propertySlug: string;
  isGuest: boolean;
  /** Site admin or this property's admin (may remove anyone's video). */
  canManage: boolean;
  currentUserId: string | null;
}) {
  const supabase = await createClient();
  const { data: rows } = await fetchPropertyVideos(supabase, propertyId);

  const videos = rows ?? [];
  // Members' visits ask YouTube for missing transcripts, two videos at a time.
  const captionsOn = !isGuest && youTubeUploadConfigured();
  const checkNow = new Set(
    captionsOn
      ? videos.filter((v) => captionsDue(v as unknown as CaptionsRow, false)).slice(0, 2).map((v) => v.id)
      : [],
  );
  if (isGuest && videos.length === 0) return null;

  return (
    <>
      <SectionRule label="Show me how" />
      <section className="flex flex-col gap-6">
        <header className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h2 className="font-display text-2xl leading-tight text-foreground sm:text-[1.75rem]">
              How-To Videos
            </h2>
            <p className="text-sm text-foreground-muted">
              Short clips on how things work here.
            </p>
          </div>
          {!isGuest && (
            <AddVideoSheet
              propertyId={propertyId}
              propertySlug={propertySlug}
              uploadEnabled={youTubeUploadConfigured()}
            />
          )}
        </header>

        {videos.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-6 py-8 text-sm italic text-foreground-subtle">
            No videos yet. A minute of video can save a page of instructions:
            cleaning the grill, opening the water, putting the boat away.
          </p>
        ) : (
          <div className="grid gap-x-10 gap-y-12 md:grid-cols-2">
            {videos.map((v, i) => {
              // The database gives a guest no draft, only approved steps.
              const draft = v.draft as unknown as (VideoSteps & { review_notes: unknown }) | null;
              const from = isGuest || !draft ? v : draft;
              const content: VideoSteps = {
                summary: from.summary,
                steps: from.steps,
                timing_tags: from.timing_tags,
                equipment: from.equipment,
              };
              const approved = v.summary_status === "approved";
              const notes = readNotes(draft?.review_notes);
              const tile: VideoTileData = {
                id: v.id as string,
                youtubeId: v.youtube_id as string,
                title: v.title as string,
                description: (v.description as string | null) ?? null,
                processingStatus: v.processing_status as VideoTileData["processingStatus"],
                transcript: (v.transcript as string | null) ?? null,
                fromCaptions: v.transcript_source === "auto",
                captions:
                  captionsOn && wantsCaptions(v as unknown as CaptionsRow)
                    ? {
                        checkNow: checkNow.has(v.id),
                        status: v.captions_status as CaptionsStatus | null,
                        stillChecking: (v.captions_checks as number) < VISIT_CHECKS_MAX,
                      }
                    : null,
                // A draft and what to check in it are for members. A guest's
                // browser isn't sent them.
                steps: isGuest
                  ? approved
                    ? { content, approved, warnings: [], quotes: {} }
                    : null
                  : {
                      content,
                      approved,
                      warnings: warningsFor(v.transcript, content, notes),
                      quotes: Object.fromEntries(
                        notes.flatMap((n) => (n.kind === "step" ? [[n.step, n.quote]] : [])),
                      ),
                    },
              };
              return (
                <VideoTile
                  key={tile.id}
                  video={tile}
                  propertySlug={propertySlug}
                  descriptionNode={
                    tile.description ? (
                      <Markdown source={tile.description} tone="ledger" />
                    ) : null
                  }
                  canEdit={!isGuest}
                  canSuggest={suggestionsConfigured()}
                  canRemove={
                    !isGuest &&
                    (canManage ||
                      (!!currentUserId && v.added_by === currentUserId))
                  }
                  isFirst={i === 0}
                  isLast={i === videos.length - 1}
                />
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
