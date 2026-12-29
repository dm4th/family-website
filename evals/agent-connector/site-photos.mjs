// Photos added on the site, in a real browser with a real Storage server (PRD 47
// s3): every place that takes one, each format, and what's left afterwards.
// Every picture is made up (pictures.mjs). Needs Playwright, like open-forms.mjs.
//
//   REAL_STORAGE=<checkout> STORAGE_NODE=<node> SUITES="site-photos" parity.sh
//
// PRINTS_ONLY=1 adds just the formats a browser prepares itself and prints what
// was stored, so two builds of the site can be compared with diff.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import fs from "node:fs";
import JSZip from "jszip";
import sharp from "sharp";
import { GPS, Q, TURNED, WIDE, colorsOf, heic, off, quarters } from "./pictures.mjs";
import { BASE, SUPABASE, agentToken, browserToken, cookie, id, sql } from "./stack.mjs";

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require("playwright"); } catch { playwright = require(`${execSync("npm root -g", { encoding: "utf8" }).trim()}/playwright`); }
let failed = 0, count = 0;
function check(ok, name, extra) {
  count++; if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || extra === undefined ? "" : `  ${JSON.stringify(extra).slice(0, 1500)}`}`);
}
const PROPERTY = id(2, 1), ALBUM = id("f", 1), STAGING = "photo-staging";
const HEIC_COLORS = [WIDE[2], WIDE[0], WIDE[3], WIDE[1]];
sql(`insert into albums (id, title, created_by) values ('${ALBUM}', 'Old Scans', '${id(1, 1)}') on conflict do nothing`);
sql(`insert into auth.oauth_clients (id, client_name) values ('${id("e", 1)}', 'Test Agent') on conflict do nothing`);

// ---- What's in the database and in Storage
const fetchFile = async (bucket, path) => {
  const res = await fetch(`${SUPABASE}/storage/v1/object/authenticated/${bucket}/${path}`, { headers: { authorization: `Bearer ${browserToken(1)}`, apikey: "x" } });
  return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
};
const files = (bucket) => JSON.parse(sql(`select coalesce(json_agg(name order by name), '[]') from storage.objects where bucket_id = '${bucket}' and name not like 'p43/%'`));
const photoIds = () => new Set(JSON.parse(sql("select coalesce(json_agg(id), '[]') from photos")));
/** Rows added since, oldest first. */
const added = (before) => JSON.parse(sql(`select coalesce(json_agg(to_jsonb(p) || jsonb_build_object(
    'albums', (select array_agg(album_id) from album_photos a where a.photo_id = p.id),
    'people', (select array_agg(profile_id) from photo_subjects s where s.photo_id = p.id)) order by p.created_at), '[]') from photos p`)).filter((p) => !before.has(p.id));
const thumbOf = (path) => path.replace(/(\.[^.]+)$/, "_thumb$1");
const state = () => ({ photos: files("photos"), staging: files(STAGING), rows: photoIds().size });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const until = async (test, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await test()) return true; return false; };

const jpeg = await (await quarters(3000, 2000)).withExif(GPS).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
const png = await (await quarters(800, 600)).png().toBuffer();
const webp = await (await quarters(2400, 2400)).webp({ quality: 95 }).toBuffer();
const gif = await (await quarters(300, 200)).gif().toBuffer();
const as = (name, mimeType, buffer) => ({ name, mimeType, buffer });
const HEIC = as("IMG_0001.HEIC", "image/heic", heic);
const OTHERS = [as("sideways.jpg", "image/jpeg", jpeg), as("drawing.png", "image/png", png), as("wide.webp", "image/webp", webp), as("moving.gif", "image/gif", gif)];

/** A stored HEIC: two JPEGs, the right sizes, upright, in its colors, no metadata. */
async function checkConverted(what, p) {
  check(/^[0-9a-f]{2}\/[0-9a-f-]{36}\.jpg$/.test(p?.storage_path) && p.source === "upload" && p.uploaded_by, `${what}: added as a .jpg`, p);
  for (const [path, w, h] of [[p.storage_path, 900, 1200], [thumbOf(p.storage_path), 300, 400]]) {
    const bytes = await fetchFile("photos", path);
    const meta = bytes ? await sharp(bytes).metadata() : {};
    const extra = ["exif", "xmp", "iptc", "icc", "orientation"].filter((k) => meta[k]);
    const type = sql(`select metadata ->> 'mimetype' from storage.objects where bucket_id = 'photos' and name = '${path}'`);
    check(meta.format === "jpeg" && type === "image/jpeg" && meta.width === w && meta.height === h && extra.length === 0 && !bytes.includes("Exif") && !bytes.includes("GPS") && off(await colorsOf(bytes), HEIC_COLORS) <= 6,
      `${what}: ${w} x ${h} JPEG, upright, in its colors, no metadata`, { ...meta, type, extra });
  }
}

// ---- The browser. Its own security rules expect Supabase on https.
const browser = await playwright.chromium.launch({ args: ["--disable-web-security"] });
const problems = [];
async function visit(n, path, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 1000 }, bypassCSP: true, ...options });
  await context.addCookies(cookie(n).split("; ").map((c) => ({ name: c.slice(0, c.indexOf("=")), value: c.slice(c.indexOf("=") + 1), url: BASE })));
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(String(e)));
  await page.goto(BASE + path, { waitUntil: "networkidle" });
  return page;
}
const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
const PLACES = {
  "a property": { path: "/properties/p43-one", sheet: true, right: (p) => p.property_id === PROPERTY && !p.is_archival },
  "a profile": { path: `/family/${id(1, 1)}`, sheet: true, right: (p) => same(p.people, [id(1, 1)]) && !p.property_id },
  "an album": { path: `/family/archive/${ALBUM}`, right: (p) => p.is_archival && same(p.albums, [ALBUM]) },
};
/** Pick files in a place's uploader. */
async function pick(page, place, chosen) {
  if (place.sheet && !(await page.getByRole("dialog").count())) await page.getByRole("button", { name: "Add Photos" }).first().click();
  await page.locator('input[type=file][accept^="image/*"]').setInputFiles(chosen);
}
const says = (page, text, timeout = 30000) => page.getByText(text).first().waitFor({ timeout }).then(() => true, () => false);
const px = (loc) => loc.evaluate((e) => parseFloat(getComputedStyle(e).fontSize));

// ---- 1. JPEG, PNG, WebP and GIF: made in the browser, as before
{
  const page = await visit(1, PLACES["a property"].path);
  const before = photoIds();
  let converts = 0;
  page.on("request", (r) => { if (r.url().includes("/api/photos/")) converts++; });
  await pick(page, PLACES["a property"], OTHERS);
  const done = await says(page, "Added 4 photos.");
  const rows = added(before);
  check(done && rows.length === 4 && converts === 0 && files(STAGING).length === 0, "JPEG, PNG, WebP and GIF: added, with nothing staged or sent to be converted", { rows, converts });
  const sizes = [[1365, 2048, 267, 400, TURNED], [800, 600, 400, 300, Q], [2048, 2048, 400, 400, Q], [300, 200, null, null, Q]];
  for (const [i, p] of rows.entries()) {
    const name = OTHERS[i].name, main = await fetchFile("photos", p.storage_path), thumb = await fetchFile("photos", thumbOf(p.storage_path));
    const [m, t] = [await sharp(main).metadata(), thumb && (await sharp(thumb).metadata())];
    const [w, h, tw, th, colors] = sizes[i];
    check(m.width === w && m.height === h && (t?.width ?? null) === tw && (t?.height ?? null) === th && off(await colorsOf(main), colors) <= 8, `${name}: the sizes and colors it should be`, { m, t });
    if (name.endsWith(".gif")) check(main.equals(gif) && p.storage_path.endsWith(".gif"), "the GIF is stored just as it was");
    console.log(`print: ${name} ${p.storage_path.split(".").pop()} ${p.source} ${createHash("sha256").update(main).digest("hex")} ${thumb ? createHash("sha256").update(thumb).digest("hex") : "no thumbnail"}`);
  }
  await page.context().close();
}
if (process.env.PRINTS_ONLY) { await browser.close(); process.exit(failed ? 1 : 0); }

// ---- 2. A HEIC in every place, among other files
for (const [what, place] of Object.entries(PLACES)) {
  const page = await visit(1, place.path);
  const before = photoIds();
  await pick(page, place, [HEIC, OTHERS[1]]);
  check(await says(page, "Added 2 photos."), `${what}: a HEIC and a PNG are added`);
  const rows = added(before);
  check(rows.length === 2 && rows.every(place.right), `${what}: both are attached to it`, rows);
  await checkConverted(what, rows[0]);
  check(files(STAGING).length === 0, `${what}: the uploaded original is gone`);
  // On a fresh page, as anyone would see it.
  const fresh = await visit(2, place.path);
  const file = rows[0].storage_path.split("/")[1].replace(".jpg", "");
  const shown = await until(() => fresh.evaluate((f) => { const e = [...document.images].find((i) => i.src.includes(f)); e?.scrollIntoView(); return e?.naturalWidth > 0; }, file));
  check(shown, `${what}: someone else's browser shows it`);
  await fresh.context().close();
  await page.context().close();
}

// ---- 3. An album's zip
{
  const zip = new JSZip();
  zip.file("scans/IMG_0002.heic", heic);
  zip.file("scans/one.png", png);
  zip.file("scans/broken.heic", heic.subarray(0, 2500));
  const page = await visit(1, PLACES["an album"].path);
  const before = photoIds(), had = files("photos").length;
  await page.fill("#circa-all", "Summer 1972");
  await page.locator('input[type=file][accept^=".zip"]').setInputFiles(as("scans.zip", "application/zip", await zip.generateAsync({ type: "nodebuffer" })));
  check(await says(page, /skipped 1/), "a zip: two added, one skipped");
  const rows = added(before);
  check(rows.length === 2 && rows.every(PLACES["an album"].right) && rows.every((p) => p.circa === "Summer 1972"), "a zip: both are in the album, dated", rows);
  await checkConverted("a zip", rows.find((p) => p.storage_path.endsWith(".jpg")));
  await page.getByText("Show skipped files").click();
  const line = page.getByText("We couldn't read that photo. Try saving it as a JPEG first.");
  check((await line.isVisible()) && (await line.textContent()).startsWith("broken.heic") && (await px(line)) >= 14, "a zip: it says which couldn't be read, and what to do");
  check(files(STAGING).length === 0 && files("photos").length === had + 4, "a zip: nothing is left of the one skipped");
  await shot(page, "zip");
  await page.context().close();
}

// ---- 4. Names and types that don't match the file
{
  const page = await visit(1, PLACES["a property"].path);
  for (const [what, file] of Object.entries({
    "a HEIC with no type, as Windows gives it": as("IMG_0003.HEIC", "", heic),
    "a HEIC named .jpg": as("IMG_0004.jpg", "image/jpeg", heic),
    "a HEIC called HEIF": as("IMG_0005.heif", "image/heif", heic),
  })) {
    const before = photoIds();
    await pick(page, PLACES["a property"], file);
    await until(() => added(before).length === 1);
    await checkConverted(what, added(before)[0]);
    await until(() => files(STAGING).length === 0);
  }
  const before = photoIds();
  await pick(page, PLACES["a property"], as("IMG_0006.HEIC", "image/heic", jpeg));
  await until(() => added(before).length === 1);
  const bytes = await fetchFile("photos", added(before)[0]?.storage_path);
  const meta = await sharp(bytes).metadata();
  check(meta.width === 1365 && !meta.exif && !bytes.includes("Test Maker") && off(await colorsOf(bytes), TURNED) <= 6, "a JPEG named .heic: added, upright, with no metadata", meta);
  await page.context().close();
}

// ---- 5. Progress, and files that can't be read
{
  const page = await visit(1, PLACES["a property"].path, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  let go;
  await page.route("**/api/photos/convert", async (route) => { await new Promise((r) => (go = r)); await route.continue(); });
  await pick(page, PLACES["a property"], [HEIC]);
  const line = page.getByText("Converting IMG_0001.HEIC to a JPEG. This can take a few seconds.");
  check(await line.waitFor().then(() => true, () => false) && (await px(line)) >= 14 && (await line.getAttribute("aria-live")) === "polite" && (await page.getByRole("button", { name: "Converting 1/1…" }).isDisabled()), "while it converts, it says so, readably, and to a screen reader");
  await shot(page, "converting");
  go();
  check(await says(page, "Added 1 photo."), "and when it's done");
  await page.unroute("**/api/photos/convert");

  const before = state();
  const UNREADABLE = "We couldn't read that photo. Try saving it as a JPEG first.";
  for (const [what, file, message] of [
    ["a damaged HEIC", as("cut-short.heic", "image/heic", heic.subarray(0, 2500)), UNREADABLE],
    ["a web page named .heic", as("page.heic", "image/heic", Buffer.from("<html></html>")), UNREADABLE],
    ["a HEIC over 50 megapixels", as("huge.heic", "image/heic", fs.readFileSync(new URL("./photos/over-50-megapixels.heic", import.meta.url))), "That photo is over 50 megapixels. Try saving it as a smaller JPEG first."],
  ]) {
    await pick(page, PLACES["a property"], file);
    const told = page.getByText(`${file.name}: ${message}`);
    check(await told.waitFor({ timeout: 30000 }).then(() => true, () => false) && (await px(told)) >= 14, `${what}: it says so plainly`);
    check(same(state(), before), `${what}: nothing is stored`, state());
  }
  const rows = photoIds();
  await pick(page, PLACES["a property"], [as("cut-short.heic", "image/heic", heic.subarray(0, 2500)), OTHERS[1]]);
  check(await says(page, "Added 1 photo.") && (await page.getByText(`cut-short.heic: ${UNREADABLE}`).isVisible()) && added(rows).length === 1, "one bad and one good: the good one is added, and it names the bad one");
  await shot(page, "one-bad-one-good");
  await page.context().close();
}

// ---- 6. When something goes wrong on the way, and what's left behind
{
  const page = await visit(1, PLACES["a property"].path);
  const before = state();
  await page.route("**/api/photos/convert", (route) => route.abort());
  await pick(page, PLACES["a property"], [HEIC]);
  check(await says(page, /We lost the connection/) && same(state(), before), "the connection drops: it says so, and the original isn't left behind", state());
  await page.unroute("**/api/photos/convert");

  // A tab closed before the server was asked: an old one, and one just now.
  const stage = async (n) => {
    const path = `${id(1, n)}/site/${crypto.randomUUID()}`;
    await fetch(`${SUPABASE}/storage/v1/object/${STAGING}/${path}`, { method: "POST", headers: { authorization: `Bearer ${browserToken(n)}`, apikey: "x", "content-type": "image/heic" }, body: heic });
    return path;
  };
  const [old, recent, theirs] = [await stage(1), await stage(1), await stage(9)];
  sql(`update storage.objects set created_at = now() - interval '2 hours' where name in ('${old}', '${theirs}')`);
  await pick(page, PLACES["a property"], [OTHERS[1]]);
  await until(() => !files(STAGING).includes(old));
  check(same(files(STAGING), [recent, theirs].sort()), "the next photo of any kind clears that person's old leftovers, and only those", files(STAGING));
  await page.context().close();

  // ---- 7. The route itself, asked directly
  const ask = async (cookies, body, headers = {}) => {
    const res = await fetch(`${BASE}/api/photos/convert`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...(cookies ? { cookie: cookies } : {}), ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.text()).slice(0, 200) };
  };
  const attachment = { kind: "property", propertyId: PROPERTY };
  const start = state();
  for (const [what, who, body, headers] of [
    ["someone else's staged file", cookie(1), { stagedPath: theirs, attachment }],
    ["a site admin asking for a member's", cookie(2), { stagedPath: recent, attachment }],
    ["nobody signed in", null, { stagedPath: recent, attachment }],
    ["a guest", cookie(3), { stagedPath: recent, attachment }],
    ["a deactivated member", cookie(6), { stagedPath: recent, attachment }],
    ["the person's own agent, as a cookie", cookie(1, agentToken(1)), { stagedPath: recent, attachment }],
    ["the person's own agent, as a bearer token", null, { stagedPath: recent, attachment }, { authorization: `Bearer ${agentToken(1)}` }],
    ["a form from another site", cookie(1), { stagedPath: recent, attachment }, { "content-type": "text/plain" }],
    ["an existing photo's path", cookie(1), { stagedPath: "p43/7.jpg", attachment }],
    ["a path that climbs", cookie(1), { stagedPath: `${id(1, 1)}/site/../../${theirs}`, attachment }],
    ["no attachment", cookie(1), { stagedPath: recent }],
    ["a file that isn't there", cookie(1), { stagedPath: `${id(1, 1)}/site/${crypto.randomUUID()}`, attachment }],
  ]) {
    const r = await ask(who, body, headers);
    check(r.status >= 300 && !r.body.includes('"ok":true') && same(state(), start), `refused, and nothing changes: ${what}`, r);
  }
  const nowhere = await ask(cookie(1), { stagedPath: recent, attachment: { kind: "property", propertyId: id(2, 99) } });
  const end = state();
  check(nowhere.body.includes('"ok":false') && same(end.photos, start.photos) && end.rows === start.rows && same(end.staging, [theirs]), "a property that doesn't exist: no photo, neither copy, and the original is deleted", nowhere);
}

// ---- 8. The file chooser
for (const [what, userAgent, accept] of [["Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", "image/*,.heic,.heif"], ["a phone", "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1", "image/*"]]) {
  const page = await visit(1, PLACES["an album"].path, { userAgent });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Add Scans" }).click()]);
  check((await chooser.element().getAttribute("accept")) === accept, `the file chooser on ${what} asks for ${accept}`);
  await page.context().close();
}
check(problems.length === 0, "no page errors", problems);
await browser.close();
console.log(`${count} checks, ${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
