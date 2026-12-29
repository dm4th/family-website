// Add a photo the browser can't prepare itself: a HEIC (PRD 47 s3).
//
// The browser has already put the file in the private staging bucket, so the
// request here is only its path. This makes the site's two JPEGs, as the browser
// does for any other photo, deletes the staged file and adds the photo. Every
// step is done as the signed-in person, so Storage and the database decide what
// they may do. The staged file can hold a location; the JPEGs hold no metadata.
//
// A route and not a server action, because an action runs with whichever page
// it's called from: this way one function has the decoder and the time it needs.

import { z } from "zod";

import {
  DISPLAY,
  MAX_PHOTO_PIXELS,
  PhotoError,
  THUMB,
  reencodePhoto,
  type PhotoProblem,
} from "@/lib/media/reencode";
import {
  MAX_PHOTO_BYTES,
  PHOTOS_BUCKET,
  STAGING_BUCKET,
  generatePhotoPath,
  isOwnStagedPhotoPath,
  thumbPathFor,
} from "@/lib/photo-utils";
import { createClient } from "@/lib/supabase/server";
import { recordUploadedPhoto, type RecordUploadResult } from "@/app/(app)/photos/actions";

export const runtime = "nodejs";
export const maxDuration = 60;

const body = z.object({
  stagedPath: z.string().max(200),
  attachment: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("profile"), profileId: z.guid() }),
    z.object({ kind: z.literal("property"), propertyId: z.guid() }),
    z.object({ kind: z.literal("album"), albumId: z.guid() }),
  ]),
  takenOn: z.string().nullish(),
  circa: z.string().nullish(),
});

const UNREADABLE = "We couldn't read that photo. Try saving it as a JPEG first.";
const PROBLEM: Record<PhotoProblem, string> = {
  damaged: UNREADABLE,
  not_a_photo: UNREADABLE,
  too_many_bytes: `That photo is larger than ${MAX_PHOTO_BYTES / 1024 / 1024}MB. Try saving it as a smaller JPEG first.`,
  too_many_pixels: `That photo is over ${MAX_PHOTO_PIXELS / 1_000_000} megapixels. Try saving it as a smaller JPEG first.`,
};
const TRY_AGAIN = "We couldn't add that photo. Please try again.";

const answer = (result: RecordUploadResult, status = 200) =>
  Response.json(result, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (status: number, message: string) => answer({ ok: false, message }, status);

export async function POST(request: Request): Promise<Response> {
  // Another site's page can't send this type without asking first, and is refused.
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return refuse(415, TRY_AGAIN);
  }
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return refuse(400, TRY_AGAIN);
  const { stagedPath, ...photo } = parsed.data;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return refuse(401, "Not signed in");
  if (!isOwnStagedPhotoPath(stagedPath, user.id)) return refuse(400, TRY_AGAIN);

  const staging = supabase.storage.from(STAGING_BUCKET);
  const photos = supabase.storage.from(PHOTOS_BUCKET);
  try {
    const { data: file, error } = await staging.download(stagedPath);
    if (error || !file) {
      console.error("[photo] staged file not read", error?.message);
      return refuse(404, TRY_AGAIN);
    }
    const { images } = await reencodePhoto(Buffer.from(await file.arrayBuffer()), [DISPLAY, THUMB]);

    const storagePath = generatePhotoPath("photo.jpg");
    const paths = [storagePath, thumbPathFor(storagePath)];
    const saved = await Promise.all(
      paths.map((path, i) => photos.upload(path, images[i].data, { contentType: "image/jpeg", upsert: false })),
    );
    const failed = saved.find((s) => s.error);
    if (failed) {
      console.error("[photo] copies not saved", failed.error?.message);
      await photos.remove(paths);
      return refuse(500, TRY_AGAIN);
    }
    // If it can't add the photo, it deletes both copies.
    return answer(await recordUploadedPhoto({ storagePath, ...photo }));
  } catch (err) {
    if (err instanceof PhotoError) return refuse(422, PROBLEM[err.problem]);
    console.error("[photo] not converted", err instanceof Error ? err.message : err);
    return refuse(500, TRY_AGAIN);
  } finally {
    // Whatever happened. If this fails, clearStagedPhotos() finds it later.
    const { error } = await staging.remove([stagedPath]);
    if (error) console.error("[photo] staged file not deleted", error.message);
  }
}
