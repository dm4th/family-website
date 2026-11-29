import { createClient } from "@/lib/supabase/server";
import { Markdown } from "@/components/markdown";
import { SectionRule } from "@/components/shell";
import { youTubeUploadConfigured } from "@/lib/youtube/channel";
import { AddVideoSheet } from "./add-video-sheet";
import { VideoTile, type VideoTileData } from "./video-tile";

/**
 * How-To Videos on the property page (PRD 41, slice 1).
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
  const { data: rows } = await supabase
    .from("property_videos")
    .select(
      "id, youtube_id, title, description, processing_status, transcript, added_by",
    )
    .eq("property_id", propertyId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });

  const videos = rows ?? [];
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
              const tile: VideoTileData = {
                id: v.id as string,
                youtubeId: v.youtube_id as string,
                title: v.title as string,
                description: (v.description as string | null) ?? null,
                processingStatus: v.processing_status as VideoTileData["processingStatus"],
                transcript: (v.transcript as string | null) ?? null,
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
