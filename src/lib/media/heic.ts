// Reading a HEIC photo's pixels (PRD 47 s1). Server only.
//
// The sharp that npm installs can't read HEIC, so libheif (as WebAssembly, from
// libheif-js, unmodified) does. It turns the picture upright and gives a file's
// main picture: a Live Photo's still, or the one its maker marked.
//
// Each photo is read in its own worker thread, which ends with it. Reading takes
// seconds and hundreds of megabytes: this way the server keeps answering, the
// memory comes back, and a damaged file that crashes the decoder takes nothing
// else with it.

import { createRequire } from "node:module";
import path from "node:path";
import { Worker } from "node:worker_threads";

export type HeicPixels = {
  width: number;
  height: number;
  /** Four bytes a pixel, upright. */
  rgba: Buffer;
  /** The color profile the pixels are in, when the file carries one. */
  icc: Buffer | null;
  /** Or its color primaries by number (ITU-T H.273), when that's what it says. */
  primaries: number | null;
};

export type HeicRefusal = "damaged" | "too_large";

/** Longer than any photo we take should need. */
const TIMEOUT_MS = 25_000;

// Plain JavaScript in a string, so no bundler has to know about it. It calls
// libheif's C functions: libheif-js's own wrapper passes on neither the main
// picture nor the color profile. Every call that can fail writes a heif_error
// (code, subcode, message) to its first argument.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const lib = require(workerData.library);
const fourcc = (s) => ((s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3)) >>> 0;
const err = lib._malloc(16), out = lib._malloc(4);
const word = (p) => lib.HEAPU32[p >> 2];
const done = (answer, move) => { parentPort.postMessage(answer, move); };
const must = () => { if (word(err) !== 0) throw new Error("libheif " + word(err) + "." + word(err + 4)); };
(() => {
  try {
    const bytes = workerData.bytes;
    const input = lib._malloc(bytes.length);
    lib.HEAPU8.set(bytes, input);
    const ctx = lib._heif_context_alloc();
    lib._heif_context_read_from_memory_without_copy(err, ctx, input, bytes.length, 0); must();
    lib._heif_context_get_primary_image_handle(err, ctx, out); must();
    const handle = word(out);
    const width = lib._heif_image_handle_get_width(handle), height = lib._heif_image_handle_get_height(handle);
    if (!(width > 0 && height > 0)) throw new Error("no size");
    if (width * height > workerData.maxPixels) return done({ refused: "too_large" });

    let icc = null, primaries = null;
    const kind = lib._heif_image_handle_get_color_profile_type(handle) >>> 0;
    if (kind === fourcc("prof") || kind === fourcc("rICC")) {
      const size = lib._heif_image_handle_get_raw_color_profile_size(handle);
      if (size > 0 && size < 4 * 1024 * 1024) {
        const at = lib._malloc(size);
        lib._heif_image_handle_get_raw_color_profile(err, handle, at); must();
        icc = lib.HEAPU8.slice(at, at + size);
        lib._free(at);
      }
    } else if (kind === fourcc("nclx")) {
      lib._heif_image_handle_get_nclx_color_profile(err, handle, out);
      if (word(err) === 0) primaries = word(word(out) + 4);
    }

    // heif_colorspace_RGB, heif_chroma_interleaved_RGBA, no options.
    lib._heif_decode_image(err, handle, out, 1, 11, 0); must();
    const image = word(out);
    // heif_channel_interleaved
    const w = lib._heif_image_get_width(image, 10), h = lib._heif_image_get_height(image, 10);
    if (w * h > workerData.maxPixels) return done({ refused: "too_large" });
    const plane = lib._heif_image_get_plane_readonly(image, 10, out);
    const stride = word(out);
    if (!plane || w < 1 || h < 1 || stride < w * 4) throw new Error("no pixels");
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) rgba.set(lib.HEAPU8.subarray(plane + y * stride, plane + y * stride + w * 4), y * w * 4);
    done({ width: w, height: h, rgba, icc, primaries }, [rgba.buffer]);
  } catch (e) {
    done({ refused: "damaged", why: String(e && e.message).slice(0, 200) });
  }
})();
`;

/** Read a HEIC file's main picture. The refusal says why it couldn't be. */
export async function readHeic(
  bytes: Uint8Array,
  maxPixels: number,
): Promise<HeicPixels | { refused: HeicRefusal }> {
  // next.config.ts sends this package with the function that needs it.
  const library = createRequire(path.join(process.cwd(), "package.json")).resolve(
    "libheif-js/wasm-bundle",
  );
  const worker = new Worker(WORKER, {
    eval: true,
    workerData: { bytes, maxPixels, library },
    // The decoder prints its own warnings about odd files.
    stdout: true,
    stderr: true,
    env: {},
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await new Promise<
      | { width: number; height: number; rgba: Uint8Array; icc: Uint8Array | null; primaries: number | null }
      | { refused: HeicRefusal; why?: string }
    >((resolve) => {
      const damaged = (why: string) => resolve({ refused: "damaged", why });
      worker.once("message", resolve);
      worker.once("error", (e) => damaged(e.message));
      worker.once("exit", (code) => damaged(`exit ${code}`));
      timer = setTimeout(() => damaged("took too long"), TIMEOUT_MS);
    });
    if ("refused" in answer) {
      if (answer.why) console.warn("[heic] not read:", answer.why);
      return { refused: answer.refused };
    }
    return {
      width: answer.width,
      height: answer.height,
      rgba: Buffer.from(answer.rgba.buffer),
      icc: answer.icc && Buffer.from(answer.icc),
      primaries: answer.primaries,
    };
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
