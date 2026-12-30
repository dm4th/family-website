// Transcripts from YouTube's captions (PRD 41 s2b), through the built site: which
// videos it asks about, how often, what it saves, and every call it makes with the
// channel's token. Run by parity.sh. A stand-in answers as Google
// (supabase-shim.mjs), so this doesn't show what the real one allows.
import fs from "node:fs";
import { BASE, SUPABASE, cookie, id, sql } from "./stack.mjs";

let failed = 0, count = 0;
function check(ok, name, extra) {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || extra === undefined ? "" : `  ${JSON.stringify(extra).slice(0, 1500)}`}`);
}
const manifest = JSON.parse(fs.readFileSync(new URL("../../.next/server/server-reference-manifest.json", import.meta.url)));
const actionId = (name) => Object.entries(manifest.node).find(([, v]) => v.exportedName === name)[0];
const SLUG = "p43-one", VIDEO = "41000000-0000-0000-0000-000000000009", YT = "familyvid01";
const MEMBER = 1, ADMIN = 2, GUEST = 3;
const FAMILY = "UCtest-family", FORCE = "https://www.googleapis.com/auth/youtube.force-ssl", UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
const track = (tid, kind = "asr", more = {}) => ({ id: tid, snippet: { videoId: YT, trackKind: kind, language: "en", status: "serving", isDraft: false, ...more } });
const srt = (...said) => said.map((s, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i + 1},000\n${s}\n`).join("\n");
const SAID = srt("turn the burners off", "scrape the grates");

const every = [];
const google = async (set) => {
  const asked = await (await fetch(`${SUPABASE}/__google`, { method: "POST", body: set ? JSON.stringify(set) : "" })).json();
  every.push(...asked);
  return asked;
};
const GOOD = { scopes: [UPLOAD, FORCE], videos: { [YT]: FAMILY }, tracks: { [YT]: [track("t/1")] }, files: { "t/1": SAID } };
const claude = async (reply) => (await fetch(`${SUPABASE}/__claude`, { method: "POST", body: JSON.stringify(reply) })).json();
async function ask(n, byHand = false, video = VIDEO) {
  const res = await fetch(`${BASE}/properties/${SLUG}`, { method: "POST", body: JSON.stringify([video, SLUG, byHand]), headers: { "next-action": actionId("fetchVideoCaptions"), accept: "text/x-component", cookie: cookie(n), "content-type": "text/plain;charset=UTF-8" } });
  const text = await res.text();
  const line = text.split("\n").map((l) => l.match(/^\w+:(\{"status":.*\})$/)?.[1]).find(Boolean);
  return line ? JSON.parse(line) : { http: res.status, text: text.slice(0, 400) };
}
const row = () => JSON.parse(sql(`select jsonb_build_object('transcript', transcript, 'source', transcript_source, 'status', captions_status, 'checks', captions_checks, 'steps', summary_status, 'by', updated_by) from property_videos where id = '${VIDEO}'`));
const fresh = (more = "") => {
  sql(`delete from property_videos where id = '${VIDEO}'`);
  sql(`insert into property_videos (id, property_id, youtube_id, title, sort_order, added_by) values ('${VIDEO}', '${id(2, 1)}', '${YT}', 'Cleaning the grill', 9, '${id(1, 1)}')`);
  if (more) sql(`update property_videos set ${more} where id = '${VIDEO}'`);
};
const page = async (n, path = `/properties/${SLUG}`) => (await (await fetch(`${BASE}${path}`, { headers: { cookie: cookie(n) } })).text()).replace(/\\"/g, '"');
const captionCalls = (a) => a.filter((c) => c.at.includes("/captions"));

// ---- A token from before the wider permission
await claude({ summary: "", steps: [], timingTags: [], equipment: [], flags: [] });
fresh();
await google({ ...GOOD, scopes: [UPLOAD] });
let r = await ask(MEMBER);
let asked = await google(GOOD);
check(r.status === "off" && row().checks === 0 && captionCalls(asked).length === 0, "the earlier permission: off, nothing asked or counted", { r, asked });
await google({ ...GOOD, scopes: [UPLOAD] });
let html = await page(ADMIN, "/admin/youtube");
check(/Uploads through the site are on\./.test(html) && /Automatic transcripts aren(?:'|&#x27;|’)t set up/.test(html), "the admin page says uploads are on and transcripts aren't set up");
await google(GOOD);
html = await page(ADMIN, "/admin/youtube");
check(/Automatic transcripts are on\./.test(html), "and once reconnected, that they're on");

// ---- Who may ask
await google(GOOD);
r = await ask(GUEST);
asked = await google(GOOD);
check(r.status === "error" && /Guests can't/.test(r.message) && asked.length === 0, "a guest can't, and Google isn't asked", { r, asked });
r = await ask(MEMBER, false, "41000000-0000-0000-0000-00000000ffff");
check(r.status === "error" && /not found/.test(r.message) && (await google()).length === 0, "a video that isn't on the site: not found, and Google isn't asked", r);

// ---- A video on the family channel, added by link
html = await page(MEMBER);
check(html.includes('"checkNow":true'), "a member's page asks for it");
html = await page(GUEST);
check(html.includes("Cleaning the grill") && !html.includes('"checkNow"'), "a guest's page doesn't");
await claude({ summary: "Clean it.", steps: [{ text: "Turn the burners off.", quote: "turn the burners off" }], timingTags: [], equipment: [], flags: [] });
r = await ask(MEMBER);
asked = await google(GOOD);
let v = row();
check(r.status === "saved" && v.transcript === "0:00\nturn the burners off\n0:01\nscrape the grates" && v.source === "auto" && v.status === null && v.by === null, "its captions are saved, as captions, in nobody's name", { r, v });
check(captionCalls(asked).map((c) => c.at.split("/v3")[1] + c.query).join(" ") === `/captions?part=snippet&videoId=${YT} /captions/t%2F1?tfmt=srt`, "one list and one download", asked);
for (let i = 0; i < 40 && row().steps !== "proposed"; i++) await new Promise((f) => setTimeout(f, 250));
check(row().steps === "proposed" && (await claude({})).length === 1, "steps follow as a draft, and nobody has approved them", row());
r = await ask(MEMBER, true);
check(r.status === "not_now" && (await google(GOOD)).length === 0, "nothing more to ask");
check(/From YouTube(?:'|&#x27;|’)s captions/.test(await page(MEMBER)) || (await page(MEMBER)).includes('"fromCaptions":true'), "the page says where it came from");

// ---- Two visits at once
fresh();
const both = await Promise.all([ask(MEMBER), ask(ADMIN)]);
asked = await google(GOOD);
check(both.map((b) => b.status).sort().join() === "not_now,saved" && captionCalls(asked).length === 2, "two visits at once: asked once", { both, asked });

// ---- A person's words stay
for (const [what, set] of [["pasted", "transcript = 'Typed.', transcript_source = 'manual'"], ["removed by a person", "transcript_source = 'manual', transcript = 'x'"]]) {
  fresh(set);
  if (what !== "pasted") sql(`update property_videos set transcript = null where id = '${VIDEO}'`);
  const before = row();
  const rs = [await ask(MEMBER), await ask(MEMBER, true)];
  check(rs.every((x) => x.status === "not_now") && (await google(GOOD)).length === 0 && JSON.stringify(row()) === JSON.stringify(before), `a transcript ${what}: left alone`, { rs, v: row() });
}

// ---- Not ready, another channel, trouble
fresh();
await google({ ...GOOD, tracks: { [YT]: [track("t/1", "asr", { status: "syncing" })] } });
r = await ask(MEMBER);
v = row();
check(r.status === "waiting" && v.status === "waiting" && v.checks === 1 && v.transcript === null, "not ready: waiting", { r, v });
await google(GOOD);
r = [await ask(MEMBER), await ask(MEMBER, true)];
check(r[0].status === "not_now" && r[1].status === "error" && /few minutes ago/.test(r[1].message) && (await google(GOOD)).length === 0, "again straight away: not asked, and the button says why", r);
sql(`update property_videos set captions_checked_at = now() - interval '20 minutes' where id = '${VIDEO}'`);
r = await ask(MEMBER);
check(r.status === "saved", "later: saved", r);
fresh();
await google({ ...GOOD, videos: { [YT]: "UCsomeone-else" } });
r = await ask(MEMBER);
asked = await google(GOOD);
check(r.status === "other_channel" && captionCalls(asked).length === 0, "another channel's video: no captions asked for", { r, asked });
r = await ask(MEMBER, true);
check(r.status === "other_channel" && (await google(GOOD)).length === 0, "and never asked about again", r);
for (const privacy of ["private", "something new"]) {
  fresh();
  await google({ ...GOOD, privacy });
  r = await ask(MEMBER);
  sql(`update property_videos set captions_checked_at = now() - interval '20 minutes' where id = '${VIDEO}'`);
  const byHand = await ask(MEMBER, true);
  asked = await google(GOOD);
  check(r.status === "waiting" && byHand.status === "error" && /can't be watched by link/.test(byHand.message) && captionCalls(asked).length === 0 && row().transcript === null, `a video that's ${privacy} on YouTube: no captions asked for`, { r, byHand, asked });
}
fresh();
await google({ ...GOOD, privacy: "public" });
r = await ask(MEMBER);
check(r.status === "saved", "a public one: saved", r);
for (const trouble of [403, 500, "move", "huge"]) {
  fresh();
  await google({ ...GOOD, trouble });
  r = await ask(MEMBER);
  v = row();
  check(r.status === "error" && r.message && v.transcript === null && v.checks === 1, `trouble (${trouble}): a plain message, nothing saved, and it counts`, { r, v });
}
await google(GOOD);

// ---- Something that sounds like a code
fresh();
await google({ ...GOOD, files: { "t/1": srt("the garage door code is", "4 4 4 4") } });
r = await ask(MEMBER);
v = row();
check(r.status === "review" && !("text" in r) && v.transcript === null && v.status === "review", "a code in them: not saved, for a person to look at", { r, v });
sql(`update property_videos set captions_checked_at = now() - interval '2 minutes' where id = '${VIDEO}'`);
r = await ask(MEMBER, true);
check(r.status === "review" && /door code is/.test(r.text) && row().transcript === null, "the button brings them to the form, still not saved", r);

// ---- What the token was used for
await google();
const allowed = [["POST", "https://oauth2.googleapis.com/token"], ["GET", "https://www.googleapis.com/youtube/v3/videos"], ["GET", "https://www.googleapis.com/youtube/v3/channels"], ["GET", "https://www.googleapis.com/youtube/v3/captions"]];
const other = every.filter((c) => !allowed.some(([m, at]) => c.method === m && (c.at === at || (at.endsWith("/captions") && c.at.startsWith(`${at}/`)))));
check(every.length > 20 && other.length === 0, "every call to Google was a read, or a fresh access token", other);
const strangers = (await (await fetch(`${SUPABASE}/__youtube`)).json()).filter((c) => c.headers?.includes("authorization"));
check(strangers.length === 0, "and the token went nowhere else", strangers);
const source = fs.readFileSync(new URL("../../src/lib/youtube/channel.ts", import.meta.url), "utf8");
check((source.match(/method:\s*"/g) ?? []).length === 4 && (source.match(/method: "POST"/g) ?? []).length === 4 && !/"(DELETE|PUT|PATCH)"/.test(source), "its file has four POSTs (two sign-ins, revoke, open an upload), and no edit or delete");
const users = fs.readdirSync(new URL("../../src", import.meta.url), { recursive: true }).filter((f) => /\.tsx?$/.test(f) && !f.endsWith("youtube/channel.ts") && /env\W{1,3}YOUTUBE_REFRESH_TOKEN|googleapis\.com\/(?:upload\/)?youtube/.test(fs.readFileSync(new URL(`../../src/${f}`, import.meta.url), "utf8")));
check(users.length === 0, "and no other file uses it", users);
sql(`delete from property_videos where id = '${VIDEO}'`);
await google({});

console.log(failed ? `${failed} of ${count} FAILED` : `ALL PASSED (${count} checks)`);
process.exit(failed ? 1 : 0);
