// Photos and how-to videos through an agent (PRD 47 s1, s2).
//
// Photos: two tools, each two-step
// (../two-step.ts): request_photo_upload reserves a place and gives a link to
// send the file to; attach_photos checks the files, makes the site's copies and
// adds them to the property's gallery.
//
// The rows, their history and the limits are the database's (reserve_photos(),
// attach_photos()), and so are the storage paths. Files are moved here with the
// agent's own token, which reaches only the exact paths of its own reservation.
//
// A link is a way in for whoever holds it, so one is never logged or stored: a
// lost one is replaced by repeating the call.
//
// Videos: add_property_video, at the end. The agent uploads the clip to YouTube
// with a connection of its own and gives the site the link. The site never holds
// the clip, or a YouTube credential for this.

import { revalidatePath } from "next/cache";
import { z } from "zod";

import {
  DISPLAY,
  MAX_PHOTO_PIXELS,
  PhotoError,
  THUMB,
  reencodePhoto,
  sameType,
  type PhotoProblem,
  type Rendered,
  type Rendering,
} from "@/lib/media/reencode";
import { MAX_PHOTO_BYTES, PHOTOS_BUCKET } from "@/lib/photo-utils";
import { refreshPropertyPages } from "@/lib/property-changes";
import { parseYouTubeId, youTubeThumbnailUrl, youTubeWatchUrl } from "@/lib/youtube/ids";
import { checkYouTubeVideo } from "@/lib/youtube/oembed";
import {
  LoggedAnswer,
  ToolFailure,
  ToolRefusal,
  defineTool,
  type AgentContext,
  type ToolData,
} from "../registry";
import {
  CHANGES_SOMETHING,
  TWO_STEP,
  callTwoStep,
  confirmToken,
  quoted,
  runChange,
} from "../two-step";
import { onProperty, propertyRef, resolveProperty, rows, type PropertyRef } from "./shared";

const MEMBERS = ["member", "admin"] as const;
const STAGING_BUCKET = "photo-staging";
const MAX_PHOTOS = 5;
/** Big enough to recognize a photo, small enough to send five. */
const PREVIEW: Rendering = { maxEdge: 512, quality: 0.7 };
/** How long a link to a preview's picture works: as long as its confirmation. */
const PICTURE_LINK_SECONDS = 10 * 60;
/** Whose words a file name, a caption or a video's title are. */
const SENDER = "this member or their agent";
const UPLOADER = "whoever uploaded it to YouTube";

type Upload = {
  id: string;
  file_name: string;
  content_type: string;
  byte_size: number;
  caption: string | null;
  staged_path: string;
  display_path: string;
  thumb_path: string;
  status: "reserved" | "attached";
  expires_at: string;
};
const UPLOAD_COLUMNS =
  "id, file_name, content_type, byte_size, caption, staged_path, display_path, thumb_path, status, expires_at";

const expired = (u: Upload) => Date.parse(u.expires_at) <= Date.now();
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** This agent's own reservations, in the order asked for. Unknown ids are left out. */
async function ownUploads(ctx: AgentContext, ids: string[]): Promise<Upload[]> {
  const found = rows<Upload>(
    await ctx.supabase
      .from("agent_photo_uploads")
      .select(UPLOAD_COLUMNS)
      .eq("client_id", ctx.identity.clientId)
      .in("id", ids),
  );
  return ids.flatMap((id) => found.find((u) => u.id === id) ?? []);
}

/** Delete files. Storage's rules refuse any that are in use. Never throws. */
async function removeFiles(ctx: AgentContext, bucket: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await ctx.supabase.storage.from(bucket).remove(paths);
  if (error) console.error(`[mcp] files not cleared from ${bucket}`, error.message);
}
const copiesOf = (uploads: Upload[]) => uploads.flatMap((u) => [u.display_path, u.thumb_path]);

// ---- Asking for a place

type Reserved = {
  property: PropertyRef;
  photos: { upload_id: string | null; expires_at: string | null; content_type: string; byte_size: number }[];
  words: { photos: { file_name: string; caption: string | null }[] };
};

/**
 * What this agent left behind: files from reservations that ran out, or whose
 * photo is already added. Nothing on the site can do this on a schedule, so each
 * new request does. Never throws.
 */
async function clearLeftovers(ctx: AgentContext): Promise<void> {
  try {
    const old = rows<Upload>(
      await ctx.supabase
        .from("agent_photo_uploads")
        .select(UPLOAD_COLUMNS)
        .eq("client_id", ctx.identity.clientId)
        .is("cleared_at", null)
        .or(`status.eq.attached,expires_at.lt.${new Date().toISOString()}`)
        .order("created_at")
        .limit(100),
    );
    await Promise.all([
      removeFiles(ctx, STAGING_BUCKET, old.map((u) => u.staged_path)),
      removeFiles(ctx, PHOTOS_BUCKET, copiesOf(old.filter((u) => u.status === "reserved"))),
    ]);
  } catch (err) {
    console.error("[mcp] leftover photos not cleared", err);
  }
}

/** A fresh link for a reservation, or why it doesn't need one. */
async function uploadLink(ctx: AgentContext, u: Upload): Promise<ToolData> {
  const about = {
    upload_id: u.id,
    file_name: quoted(SENDER, u.file_name),
    content_type: u.content_type,
    byte_size: u.byte_size,
  };
  if (u.status === "attached") return { ...about, state: "already_added" };
  if (expired(u)) return { ...about, state: "expired" };
  const staging = ctx.supabase.storage.from(STAGING_BUCKET);
  try {
    if ((await staging.exists(u.staged_path)).data) {
      return { ...about, state: "already_uploaded", expires_at: u.expires_at };
    }
    const { data, error } = await staging.createSignedUploadUrl(u.staged_path);
    if (error) throw error;
    return { ...about, state: "waiting_for_file", upload_url: data.signedUrl, expires_at: u.expires_at };
  } catch (err) {
    console.error("[mcp] no upload link", err instanceof Error ? err.message : "");
    return { ...about, state: "no_link", expires_at: u.expires_at };
  }
}

const HOW_TO_UPLOAD =
  "Send each file to its upload_url with an HTTP PUT: the file's exact bytes as the body, and its content_type as the Content-Type header. Nothing else is needed, and no sign-in. Don't convert or resize the file. Each link works once. Keep the links private: whoever has one can use it. Then call attach_photos with the upload_id values, before expires_at.";

export const requestPhotoUpload = defineTool({
  name: "request_photo_upload",
  title: "Ask to Add Photos to a Property",
  description:
    `Start adding up to ${MAX_PHOTOS} photos to a property's gallery. Returns a link for each one to send the file to; attach_photos then adds them. JPEG, PNG, WebP and HEIC (iPhone) photos, up to 25 MB and 50 megapixels each. The site converts them itself. Up to 30 photos a day for each person. If a link is lost, repeat the confirmed call for a new one. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    property: propertyRef,
    photos: z
      .array(
        z.object({
          file_name: z.string().min(1).max(200).describe("The file's own name, such as IMG_1234.HEIC."),
          content_type: z
            .enum(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"])
            .describe("What kind of file it is."),
          byte_size: z.number().int().min(1).max(MAX_PHOTO_BYTES).describe("The file's exact size in bytes."),
          caption: z.string().max(500).optional().describe("A caption to show with the photo, if the person wants one."),
        }),
      )
      .min(1)
      .max(MAX_PHOTOS),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run(args, ctx) {
    const property = await resolveProperty(ctx, args.property);
    if (args.confirm_token) await clearLeftovers(ctx);
    return runChange<Reserved>(
      ctx,
      "request_photo_upload",
      {
        property_id: property.id,
        photos: args.photos.map((p) => ({ ...p, caption: p.caption ?? null })),
      },
      args.confirm_token,
      (r) => ({
        will_happen:
          "The site holds a place for each photo for 30 minutes and gives a link to send its file to. Nothing shows on the site until attach_photos adds it, which has its own preview.",
        ...onProperty(ctx, r.property),
        photos: r.photos.map((p, i) => ({
          file_name: quoted(SENDER, r.words.photos[i].file_name),
          caption: quoted(SENDER, r.words.photos[i].caption),
          content_type: p.content_type,
          size: megabytes(p.byte_size),
        })),
      }),
      async (r) => {
        const uploads = await ownUploads(ctx, r.photos.map((p) => p.upload_id as string));
        const photos = await Promise.all(uploads.map((u) => uploadLink(ctx, u)));
        return {
          ...onProperty(ctx, r.property),
          photos,
          ...(photos.some((p) => p.state === "waiting_for_file") ? { how_to_upload: HOW_TO_UPLOAD } : {}),
          ...(photos.some((p) => p.state === "no_link")
            ? { what_to_do: "The site couldn't make every link. Make exactly the same call again to get them." }
            : {}),
          ...(photos.some((p) => p.state === "expired")
            ? { what_to_do_about_expired: "Leave out confirm_token to ask for new places." }
            : {}),
        };
      },
    );
  },
});

// ---- Adding them

type Attaching = {
  property: PropertyRef;
  photos: { upload_id: string; expires_at: string }[];
  becomes_cover: boolean;
  words: { photos: { file_name: string; caption: string | null }[] };
};
type Attached = Omit<Attaching, "photos" | "words"> & {
  photos: { upload_id: string; photo_id: string }[];
};

const PROBLEM: Record<PhotoProblem, string> = {
  not_a_photo: "isn't a JPEG, PNG, WebP or HEIC photo",
  too_many_bytes: "is over 25 MB",
  too_many_pixels: `is over ${MAX_PHOTO_PIXELS / 1_000_000} megapixels`,
  damaged: "couldn't be read. It may be damaged or cut short",
};

/**
 * Read and check the uploaded files, one at a time, and make these renderings of
 * each. Null when one isn't there or isn't the size it should be: the database
 * says so, and logs it. A file the site can't use is deleted and refused.
 */
async function readUploads(
  ctx: AgentContext,
  uploads: Upload[],
  renderings: readonly Rendering[],
): Promise<Rendered[][] | null> {
  const staging = ctx.supabase.storage.from(STAGING_BUCKET);
  const made: Rendered[][] = [];
  for (const [i, u] of uploads.entries()) {
    const { data, error } = await staging.download(u.staged_path);
    if (error || !data) {
      // False only when it isn't there: any other failure throws.
      if (!(await staging.exists(u.staged_path)).data) return null;
      console.error("[mcp] uploaded photo not read", error?.message);
      throw new ToolFailure("The site couldn't read the uploaded files, and nothing was changed. Try again in a moment.");
    }
    if (data.size !== Number(u.byte_size)) return null;
    try {
      const photo = await reencodePhoto(Buffer.from(await data.arrayBuffer()), renderings);
      if (!sameType(u.content_type, photo.type)) {
        throw new ToolRefusal(
          `Upload ${i + 1} is a ${photo.type} file, but the request said ${u.content_type}. It was deleted. Ask again with request_photo_upload, giving its real type.`,
        );
      }
      made.push(photo.images);
    } catch (err) {
      if (!(err instanceof PhotoError) && !(err instanceof ToolRefusal)) throw err;
      await removeFiles(ctx, STAGING_BUCKET, [u.staged_path]);
      if (err instanceof ToolRefusal) throw err;
      throw new ToolRefusal(
        `Upload ${i + 1} ${PROBLEM[err.problem]}. It was deleted, and no photos were added. Ask again with request_photo_upload to send a different file.`,
      );
    }
  }
  return made;
}

/**
 * Save one of the site's own copies. Never written over, so when something is
 * there already the answer is whether it's this same picture.
 */
async function saveCopy(
  ctx: AgentContext,
  path: string,
  copy: Buffer,
  cacheControl?: string,
): Promise<"saved" | "another_there" | "failed"> {
  const photos = ctx.supabase.storage.from(PHOTOS_BUCKET);
  const { error } = await photos.upload(path, copy, {
    contentType: "image/jpeg",
    upsert: false,
    ...(cacheControl ? { cacheControl } : {}),
  });
  if (!error) return "saved";
  const { data: there } = await photos.download(path);
  if (there) return copy.equals(Buffer.from(await there.arrayBuffer())) ? "saved" : "another_there";
  console.error("[mcp] photo copy not saved", error.message);
  return "failed";
}

/** Save the site's two copies of each photo. One that can't be isn't there after. */
async function saveCopies(ctx: AgentContext, uploads: Upload[], made: Rendered[][]): Promise<void> {
  // From a preview, or an attempt that didn't finish.
  await removeFiles(ctx, PHOTOS_BUCKET, copiesOf(uploads));
  const wrong = await Promise.all(
    uploads.flatMap((u, i) =>
      [u.display_path, u.thumb_path].map(async (path, j) =>
        (await saveCopy(ctx, path, made[i][j].data)) === "another_there" ? [path] : [],
      ),
    ),
  );
  await removeFiles(ctx, PHOTOS_BUCKET, wrong.flat());
}

/**
 * A short-lived link to see each photo, for apps that don't show the pictures in
 * an answer. It's to the site's own small copy, saved early at the thumbnail's
 * reserved path, never to the uploaded file, which can hold a location. Null for
 * one that couldn't be made. Never throws.
 */
async function pictureLinks(ctx: AgentContext, uploads: Upload[], thumbs: Rendered[]): Promise<(string | null)[]> {
  try {
    const saved = await Promise.all(
      uploads.map(async (u, i) => {
        const save = () => saveCopy(ctx, u.thumb_path, thumbs[i].data, "0");
        let state = await save();
        if (state === "another_there") {
          // An earlier file's, sent to the same place.
          await removeFiles(ctx, PHOTOS_BUCKET, [u.thumb_path]);
          state = await save();
        }
        return state === "saved";
      }),
    );
    const { data, error } = await ctx.supabase.storage
      .from(PHOTOS_BUCKET)
      .createSignedUrls(uploads.map((u) => u.thumb_path), PICTURE_LINK_SECONDS);
    if (error) throw error;
    return uploads.map((_, i) => (saved[i] && !data[i].error && data[i].signedUrl) || null);
  } catch (err) {
    console.error("[mcp] no picture links", err instanceof Error ? err.message : "");
    return uploads.map(() => null);
  }
}

export const attachPhotos = defineTool({
  name: "attach_photos",
  title: "Add Uploaded Photos to a Property",
  description:
    `Add photos to their property's gallery, once their files have been sent to the links request_photo_upload gave. The preview comes with each picture and a picture_link to it. Before asking the person to confirm, always show them every picture, or give them its picture_link if this app can't show it. Do this without being asked: a caption or file name doesn't tell them it's the right photo. The site's copies carry no location or camera details. Removing a photo is done on the site. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    upload_ids: z
      .array(z.guid())
      .min(1)
      .max(MAX_PHOTOS)
      .describe("The upload_id values from request_photo_upload, all for one property."),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run(args, ctx) {
    const confirming = args.confirm_token !== undefined;
    const uploads = await ownUploads(ctx, args.upload_ids);
    // Anything else (one not found, expired, or already added, as a repeated
    // call's are) is the database's to answer, without the work.
    const live =
      uploads.length === args.upload_ids.length &&
      uploads.every((u) => u.status === "reserved" && !expired(u));
    const made = live
      ? await readUploads(ctx, uploads, confirming ? [DISPLAY, THUMB] : [PREVIEW, THUMB])
      : null;

    let kept = false;
    try {
      // If a copy isn't saved the database finds it missing, and adds nothing.
      if (made && confirming) await saveCopies(ctx, uploads, made);
      const answer = await runChange<Attaching>(
        ctx,
        "attach_photos",
        { upload_ids: args.upload_ids },
        args.confirm_token,
        (a) => {
          if (!made) throw new ToolFailure("A file has only just arrived. Make the same call again.");
          return {
            will_happen: `${a.photos.length === 1 ? "This photo is" : "These photos are"} added to the property's gallery.`,
            ...onProperty(ctx, a.property),
            before_you_ask:
              "Show the person every picture before asking them to confirm, without waiting to be asked. The pictures come with this answer, in the same order as photos. If this app can't show them, give the person each photo's picture_link beside its caption.",
            photos: a.photos.map((p, i) => ({
              upload_id: p.upload_id,
              picture: i + 1,
              file_name: quoted(SENDER, a.words.photos[i].file_name),
              caption: quoted(SENDER, a.words.photos[i].caption),
            })),
            who_will_see: "Everyone in the family, and any guest who has access to this property.",
            becomes_the_cover: a.becomes_cover,
            ...(a.becomes_cover
              ? { about_the_cover: "Nobody has chosen a cover photo for this property, so it shows its newest one. That will be the first photo here." }
              : {}),
            confirm_before: a.photos.map((p) => p.expires_at).sort()[0],
          };
        },
        async (a) => {
          kept = true;
          const done = a as unknown as Attached;
          await removeFiles(ctx, STAGING_BUCKET, uploads.map((u) => u.staged_path));
          revalidatePath("/properties");
          refreshPropertyPages(done.property.slug);
          return {
            result: "photos_added",
            ...onProperty(ctx, done.property),
            photos: done.photos,
            became_the_cover: done.becomes_cover,
          };
        },
      );
      if (confirming || answer.isError || !made) return answer;
      const expires = new Date(Date.now() + PICTURE_LINK_SECONDS * 1000).toISOString();
      const links = await pictureLinks(ctx, uploads, made.map(([, thumb]) => thumb));
      return new LoggedAnswer(
        {
          ...answer.data,
          photos: (answer.data.photos as ToolData[]).map((p, i) => ({ ...p, picture_link: links[i] })),
          ...(links.some(Boolean)
            ? {
                about_the_links: "Anyone who has a picture_link can see that photo until it expires. Give the links only to this person.",
                picture_links_expire_at: expires,
              }
            : {}),
          ...(links.includes(null)
            ? { about_missing_links: "The site couldn't make every link. For a new preview with links, make this call again." }
            : {}),
        },
        false,
        made.map(([small]) => small.data),
      );
    } finally {
      // Not added, or no telling. If they were, Storage refuses this.
      if (made && confirming && !kept) await removeFiles(ctx, PHOTOS_BUCKET, copiesOf(uploads));
    }
  },
});

// ---- How-to videos, by YouTube link

type VideoChange = {
  property: PropertyRef;
  id: string | null;
  youtube_id: string;
  words: { title: string; description: string | null };
};

const TOOL = "add_property_video";
const ANYONE_CAN_WATCH =
  "Anyone with the link can watch an Unlisted video, so it mustn't show door codes, lockbox locations, alarm codes or the address, on screen or spoken.";

const HOW_TO_ADD = {
  before_uploading: ANYONE_CAN_WATCH,
  steps: [
    "Upload the clip to YouTube with your own YouTube connection, if you have one. If not, the person can upload it in the YouTube app or at youtube.com. The site can't take the file from an agent.",
    "Upload it to the family's YouTube channel if that connection can choose it. Otherwise the person's own channel is fine.",
    "Set its visibility to Unlisted, allow embedding, and mark it as not made for kids. If it comes out Private, YouTube is limiting that connection, and the person can change it to Unlisted in YouTube.",
    "Call add_property_video again with the property, the link YouTube gave, and a title.",
  ],
} as const;

export const addPropertyVideo = defineTool({
  name: TOOL,
  title: "Add a How-To Video to a Property",
  description:
    `Add a YouTube video to a property's How-To Videos, from its link. If the clip isn't on YouTube yet, call this with only the property: nothing changes, and it returns the steps for getting it there. With a link and a title, it checks that YouTube can show the video on the site. Up to 10 videos a day for each person. Removing or reordering videos is done on the site. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    property: propertyRef,
    link: z
      .string()
      .max(500)
      .optional()
      .describe("The link to one YouTube video, from its Share button. Leave out to get the steps for uploading one."),
    title: z.string().max(200).optional().describe("A short title for the page, like Cleaning the grill. Needed with a link."),
    description: z
      .string()
      .max(5000)
      .optional()
      .describe("A few words about it, if the person wants them: when to do it, and anything the video doesn't show."),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run(args, ctx) {
    const property = await resolveProperty(ctx, args.property);

    if (!args.link?.trim()) {
      // The database logs it, as it does every call to a tool that can change something.
      const answer = await callTwoStep<{ property: PropertyRef }>(
        ctx,
        "agent_change",
        TOOL,
        { property_id: property.id },
        args.confirm_token,
      );
      if (answer.outcome === "refused") {
        return new LoggedAnswer({ error: "refused", message: answer.message }, true);
      }
      return new LoggedAnswer({
        outcome: "needs_a_link",
        nothing_changed: true,
        ...onProperty(ctx, property),
        how_to_add_a_video: HOW_TO_ADD,
      });
    }

    const youtubeId = parseYouTubeId(args.link);
    if (!youtubeId) {
      throw new ToolRefusal(
        "That doesn't look like a link to one YouTube video. Copy it from the Share button on YouTube.",
      );
    }
    // Before the preview only: a confirmation is for exactly this video, and a
    // repeated call has to get its answer whether or not YouTube is up.
    const onYouTube = args.confirm_token === undefined ? await checkYouTubeVideo(youtubeId) : null;
    if (onYouTube?.state === "unavailable") {
      throw new ToolRefusal(
        "YouTube won't show that video on the site, so nothing was added. It may be private, deleted, or set not to allow embedding. In YouTube, set it to Unlisted and allow embedding. If it was only just uploaded, it may still be processing: try again in a few minutes.",
      );
    }
    if (onYouTube?.state === "no_answer") {
      throw new ToolFailure("YouTube didn't answer, so the video couldn't be checked and nothing was changed. Try again in a few minutes.");
    }

    return runChange<VideoChange>(
      ctx,
      TOOL,
      {
        property_id: property.id,
        youtube_id: youtubeId,
        title: args.title ?? null,
        description: args.description ?? null,
      },
      args.confirm_token,
      (v) => ({
        will_happen: "The video is added at the end of the property's How-To Videos.",
        ...onProperty(ctx, v.property),
        video_to_add: {
          title: quoted(SENDER, v.words.title),
          description: quoted(SENDER, v.words.description),
          url: youTubeWatchUrl(v.youtube_id),
        },
        on_youtube: {
          title: quoted(UPLOADER, onYouTube?.title ?? null),
          channel: quoted(UPLOADER, onYouTube?.channel ?? null),
          thumbnail_url: youTubeThumbnailUrl(v.youtube_id),
        },
        ask_the_person_to_check: `That this is the right video, and that YouTube says it's Unlisted: the site can't tell Unlisted from Public. ${ANYONE_CAN_WATCH}`,
        who_will_see: "On the site, everyone in the family and any guest who has access to this property. On YouTube, anyone with the link.",
        if_it_changes_on_youtube: "The video stays on the YouTube channel it was uploaded to. If it's deleted or made private there, it stops playing here.",
      }),
      (v) => {
        refreshPropertyPages(v.property.slug);
        return {
          result: "video_added",
          ...onProperty(ctx, v.property),
          video_id: v.id,
          url: youTubeWatchUrl(v.youtube_id),
        };
      },
    );
  },
});
