// The made-up pictures the photo suites share (PRD 47): four flat quarters, so
// size, turning and color all show. HEIC can't be drawn here, so those are the
// two small files in photos/. Never add a real one.
import fs from "node:fs";
import sharp from "sharp";

export const Q = [[200, 60, 40], [60, 180, 70], [40, 70, 200], [230, 210, 120]];
export async function quarters(w, h, colors = Q) {
  const part = (c) => ({ create: { width: w / 2, height: h / 2, channels: 3, background: { r: c[0], g: c[1], b: c[2] } } });
  const png = await sharp({ create: { width: w, height: h, channels: 3, background: "black" } })
    .composite(colors.map((c, i) => ({ input: part(c), left: (i % 2) * (w / 2), top: Math.floor(i / 2) * (h / 2) }))).png().toBuffer();
  return sharp(png);
}
/** The middle color of each quarter. */
export async function colorsOf(bytes) {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  return [[1, 1], [3, 1], [1, 3], [3, 3]].map(([x, y]) => {
    const at = (Math.floor((info.height * y) / 4) * info.width + Math.floor((info.width * x) / 4)) * info.channels;
    return [...data.subarray(at, at + 3)];
  });
}
export const off = (a, b) => Math.max(...a.flat().map((v, i) => Math.abs(v - b.flat()[i])));
export const TURNED = [Q[2], Q[0], Q[3], Q[1]];
// photos/sideways-wide-color.heic holds Q's numbers in Display P3; these are the
// same colors in sRGB, worked out with another color library (LittleCMS in Pillow).
export const WIDE = [[217, 42, 24], [0, 183, 49], [29, 71, 208], [234, 209, 105]];
export const heic = fs.readFileSync(new URL("./photos/sideways-wide-color.heic", import.meta.url));
export const GPS = { IFD0: { Make: "Test Maker" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "1/1 2/1 3/1" } };
