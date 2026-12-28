// Any photo we accept, to the JPEGs the site keeps (PRD 47 s1). Server only.
//
// The browser does this for a photo added on the site (src/lib/image-resize.ts);
// this does it for one an agent uploaded, HEIC included. The results match:
// the same sizes and quality, upright, in sRGB, with no metadata (no location,
// no camera, no date).

import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";

import {
  DISPLAY_MAX_DIMENSION,
  DISPLAY_QUALITY,
  MAX_PHOTO_BYTES,
  THUMB_MAX_DIMENSION,
  THUMB_QUALITY,
} from "@/lib/photo-utils";
import { readHeic, type HeicPixels } from "./heic";

/** 50 megapixels: past any phone's largest photo, and what memory allows. */
export const MAX_PHOTO_PIXELS = 50_000_000;

export type PhotoType = "image/jpeg" | "image/png" | "image/webp" | "image/heic";

/** Why a file isn't one we can use. */
export type PhotoProblem = "not_a_photo" | "too_many_bytes" | "too_many_pixels" | "damaged";

export class PhotoError extends Error {
  constructor(readonly problem: PhotoProblem) {
    super(problem);
  }
}

/** What a file is, from its own bytes. Null when it's nothing we accept. */
export function sniffPhotoType(bytes: Uint8Array): PhotoType | null {
  const ascii = (from: number, to: number) => Buffer.from(bytes.subarray(from, to)).toString("latin1");
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp") {
    // The main brand, then the ones it's also compatible with. AVIF shares the
    // container, so a general brand (mif1) isn't enough.
    const size = Math.min(Buffer.from(bytes.subarray(0, 4)).readUInt32BE(0), bytes.length, 256);
    for (let at = 8; at + 4 <= size; at += 4) {
      if (at !== 12 && /^(heic|heix|heim|heis|hevc|hevx)$/.test(ascii(at, at + 4))) return "image/heic";
    }
  }
  return null;
}

/** HEIC and HEIF are one format to us, whichever a file's sender called it. */
export function sameType(declared: string, actual: PhotoType): boolean {
  return (declared.toLowerCase() === "image/heif" ? "image/heic" : declared.toLowerCase()) === actual;
}

// One photo at a time in each server instance, whoever it's for: a large one
// takes most of a gigabyte while it's being read.
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work, work);
  last = mine.catch(() => {});
  return mine;
}

/** A PNG with a color profile put in it, so sharp knows what its colors mean. */
function withProfile(png: Buffer, icc: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from("iCCPicc\0\0", "latin1"), deflateSync(icc)]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  // After the signature (8 bytes) and the first chunk, IHDR (25).
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

let displayP3: Promise<Buffer> | null = null;
/** The Display P3 profile, for a file that names it by number. */
function displayP3Profile(): Promise<Buffer> {
  displayP3 ??= sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } })
    .withIccProfile("p3")
    .png()
    .toBuffer()
    .then((b) => sharp(b).metadata())
    .then((m) => Buffer.from(m.icc as Uint8Array));
  return displayP3;
}

/** The decoder's pixels, no larger than `edge`, as an image that carries its colors' meaning. */
async function heicToPng(pixels: HeicPixels, edge: number): Promise<Buffer> {
  const png = await sharp(pixels.rgba, {
    raw: { width: pixels.width, height: pixels.height, channels: 4 },
    limitInputPixels: MAX_PHOTO_PIXELS,
  })
    .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 1 })
    .toBuffer();
  const DISPLAY_P3 = 12;
  const icc = pixels.icc ?? (pixels.primaries === DISPLAY_P3 ? await displayP3Profile() : null);
  return icc ? withProfile(png, icc) : png;
}

export type Rendering = { maxEdge: number; quality: number };
export type Rendered = { data: Buffer; width: number; height: number };

export const DISPLAY: Rendering = { maxEdge: DISPLAY_MAX_DIMENSION, quality: DISPLAY_QUALITY };
export const THUMB: Rendering = { maxEdge: THUMB_MAX_DIMENSION, quality: THUMB_QUALITY };

/**
 * Check a photo and make the JPEGs asked for. Throws PhotoError for a file we
 * can't use; its size in pixels is checked before anything is decoded.
 */
export async function reencodePhoto(
  bytes: Buffer,
  renderings: readonly Rendering[],
): Promise<{ type: PhotoType; width: number; height: number; images: Rendered[] }> {
  if (bytes.length > MAX_PHOTO_BYTES) throw new PhotoError("too_many_bytes");
  const type = sniffPhotoType(bytes);
  if (!type) throw new PhotoError("not_a_photo");
  return inTurn(async () => {
    let source = bytes;
    let size: { width: number; height: number };
    try {
      if (type === "image/heic") {
        const pixels = await readHeic(bytes, MAX_PHOTO_PIXELS);
        if ("refused" in pixels) {
          throw new PhotoError(pixels.refused === "too_large" ? "too_many_pixels" : "damaged");
        }
        size = { width: pixels.width, height: pixels.height };
        source = await heicToPng(pixels, Math.max(...renderings.map((r) => r.maxEdge)));
      } else {
        const meta = await sharp(bytes, { limitInputPixels: false }).metadata();
        if (meta.width * meta.height > MAX_PHOTO_PIXELS) throw new PhotoError("too_many_pixels");
        size = meta.autoOrient;
      }
      const images: Rendered[] = [];
      for (const { maxEdge, quality } of renderings) {
        // sharp writes no metadata unless asked, and converts to sRGB.
        const { data, info } = await sharp(source, {
          limitInputPixels: MAX_PHOTO_PIXELS,
          failOn: "error",
        })
          .autoOrient()
          .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
          .flatten({ background: "white" })
          .toColorspace("srgb")
          .jpeg({ quality: Math.round(quality * 100) })
          .toBuffer({ resolveWithObject: true });
        images.push({ data, width: info.width, height: info.height });
      }
      return { type, ...size, images };
    } catch (err) {
      if (err instanceof PhotoError) throw err;
      console.warn("[photo] not read:", err instanceof Error ? err.message.slice(0, 200) : err);
      throw new PhotoError("damaged");
    }
  });
}
