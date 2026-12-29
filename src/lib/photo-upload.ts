// Browser-only: adding one photo, the same way everywhere the site takes one
// (property and profile photos, albums, and an album's zip).
//
// The browser makes the two JPEGs itself and sends them straight to Storage. It
// can't read a HEIC, so that goes to the private staging bucket and the server
// makes the JPEGs (src/app/api/photos/convert). Files never go through a Server
// Action, whose body limit they'd break.

import {
  clearStagedPhotos,
  recordUploadedPhoto,
  type PhotoAttachment,
  type RecordUploadResult,
} from "@/app/(app)/photos/actions";
import { prepareImageForUpload } from "@/lib/image-resize";
import {
  PHOTOS_BUCKET,
  STAGING_BUCKET,
  generatePhotoPath,
  hasHeicHeader,
  stagedPhotoPath,
  thumbPathFor,
} from "@/lib/photo-utils";
import { createClient } from "@/lib/supabase/client";

export type PhotoStep = "uploading" | "converting";

type PhotoDetails = {
  attachment: PhotoAttachment;
  takenOn?: string | null;
  circa?: string | null;
};

/** Call once before a batch. Never waited for, never fails. */
export function startPhotoBatch(): void {
  clearStagedPhotos().catch(() => {});
}

export async function uploadPhoto(
  file: File,
  photo: PhotoDetails,
  onStep: (step: PhotoStep) => void,
): Promise<RecordUploadResult> {
  onStep("uploading");
  const prepared = await prepareImageForUpload(file);
  if (prepared.passthrough && (await isHeic(file, prepared.contentType))) {
    return convertOnServer(file, photo, onStep);
  }

  const supabase = createClient();
  const storagePath = generatePhotoPath(prepared.outputName);
  const { error } = await supabase.storage
    .from(PHOTOS_BUCKET)
    .upload(storagePath, prepared.display, {
      contentType: prepared.contentType,
      upsert: false,
    });
  if (error) return { ok: false, message: error.message };

  // The thumbnail is best-effort: without it, pages show the full photo. The
  // client returns errors, and the try/catch covers an unexpected reject.
  if (prepared.thumb) {
    try {
      await supabase.storage
        .from(PHOTOS_BUCKET)
        .upload(thumbPathFor(storagePath), prepared.thumb, {
          contentType: "image/jpeg",
          upsert: false,
        });
    } catch {
      // The photo itself is already stored.
    }
  }

  return recordUploadedPhoto({ storagePath, ...photo });
}

async function isHeic(file: File, type: string): Promise<boolean> {
  return (
    /^image\/hei[cf]$/i.test(type) ||
    hasHeicHeader(new Uint8Array(await file.slice(0, 256).arrayBuffer()))
  );
}

async function convertOnServer(
  file: File,
  photo: PhotoDetails,
  onStep: (step: PhotoStep) => void,
): Promise<RecordUploadResult> {
  const supabase = createClient();
  const { data } = await supabase.auth.getSession();
  if (!data.session) {
    return { ok: false, message: "You've been signed out. Sign in again to add photos." };
  }
  const staging = supabase.storage.from(STAGING_BUCKET);
  const stagedPath = stagedPhotoPath(data.session.user.id);

  // Some systems give a HEIC no type, and the upload sends the file's own.
  const { error } = await staging.upload(stagedPath, file.slice(0, file.size, "image/heic"), {
    contentType: "image/heic",
    upsert: false,
  });
  if (error) return { ok: false, message: error.message };

  onStep("converting");
  let result: RecordUploadResult;
  try {
    const res = await fetch("/api/photos/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stagedPath, ...photo }),
    });
    // Signed out, it's a redirect to a page.
    result = res.headers.get("content-type")?.startsWith("application/json")
      ? ((await res.json()) as RecordUploadResult)
      : { ok: false, message: "We couldn't add that photo. Refresh the page and try again." };
  } catch {
    result = {
      ok: false,
      message: "We lost the connection. Refresh the page to see if the photo was added before trying again.",
    };
  }
  // The server deletes the file itself. This is for when it never got that far.
  if (!result.ok) await staging.remove([stagedPath]).catch(() => {});
  return result;
}
