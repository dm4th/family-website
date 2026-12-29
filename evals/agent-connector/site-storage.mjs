// A person's own staged photos on a real Supabase Storage server (PRD 47 s3):
// a member's or admin's browser session can add, read and delete a file at
// <their id>/site/<uuid> in photo-staging, and nobody else can do anything with
// it. Every door Storage has is tried by each kind of person and by an agent.
//
//   REAL_STORAGE=<checkout> STORAGE_NODE=<node> SUITES="site-storage" parity.sh
// The policies' own matrix is supabase/tests/prd47-s3.sql.
import { randomUUID } from "node:crypto";
import { agentToken, browserToken, id, sql } from "./stack.mjs";

const STORAGE = process.env.STORAGE ?? "http://127.0.0.1:5000";
let failed = 0, count = 0;
function check(ok, name, extra) {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || extra === undefined ? "" : `  ${JSON.stringify(extra)}`}`);
}
const call = async (token, method, path, body, headers = {}) => {
  const res = await fetch(STORAGE + path, { method, body, headers: { ...(token ? { authorization: `Bearer ${token}`, apikey: "x" } : {}), ...headers } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 200) };
};
const ok = (r) => r.status >= 200 && r.status < 300;
const file = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(200, 1)]);
const HEIC = { "content-type": "image/heic" };
const JSON_TYPE = { "content-type": "application/json" };
const b = (s) => Buffer.from(s).toString("base64");
const STAGING = "photo-staging";

const upload = (token, bucket, path, headers, body = file) => call(token, "POST", `/object/${bucket}/${path}`, body, { ...HEIC, ...headers });
const replace = (token, bucket, path) => call(token, "PUT", `/object/${bucket}/${path}`, file, HEIC);
const read = (token, bucket, path) => call(token, "GET", `/object/authenticated/${bucket}/${path}`);
const signRead = (token, bucket, path) => call(token, "POST", `/object/sign/${bucket}/${path}`, JSON.stringify({ expiresIn: 60 }), JSON_TYPE);
const signUpload = (token, bucket, path, headers) => call(token, "POST", `/object/upload/sign/${bucket}/${path}`, "{}", { ...JSON_TYPE, ...headers });
const list = (token, prefix) => call(token, "POST", `/object/list/${STAGING}`, JSON.stringify({ prefix }), JSON_TYPE);
const remove = (token, bucket, path) => call(token, "DELETE", `/object/${bucket}`, JSON.stringify({ prefixes: [path] }), JSON_TYPE);
const removeOne = (token, bucket, path) => call(token, "DELETE", `/object/${bucket}/${path}`);
const between = (what, token, from, to) => call(token, "POST", `/object/${what}`, JSON.stringify({ bucketId: from[0], sourceKey: from[1], destinationBucket: to[0], destinationKey: to[1] }), JSON_TYPE);
const resumable = (token, bucket, path, headers) => call(token, "POST", "/upload/resumable", file, {
  "tus-resumable": "1.0.0", "upload-length": String(file.length), "content-type": "application/offset+octet-stream",
  "upload-metadata": `bucketName ${b(bucket)},objectName ${b(path)},contentType ${b("image/heic")}`, ...headers,
});

const stored = (bucket, path) => sql(`select count(*) from storage.objects where bucket_id = '${bucket}' and name = '${path}'`) === "1";
const version = (bucket, path) => sql(`select version from storage.objects where bucket_id = '${bucket}' and name = '${path}'`);
const staged = (n) => `${id(1, n)}/site/${randomUUID()}`;
const stagedCount = () => sql(`select count(*) from storage.objects where bucket_id = '${STAGING}'`);
const drop = () => sql(`begin; set local storage.allow_delete_query = 'true'; delete from storage.objects where name not like 'p43/%' and bucket_id in ('photos', '${STAGING}'); delete from agent_photo_uploads; commit`);
sql(`insert into auth.oauth_clients (id, client_name) values ('${id("e", 1)}', 'Test Agent') on conflict do nothing`);
drop();

const PEOPLE = { member: 1, "property admin": 9, "site admin": 2, guest: 3, "guest with no grant": 4, "deactivated member": 6 };
const MAY = ["member", "property admin", "site admin"];
/** Everyone who might ask, and whether as themselves or through their agent. */
const everyone = [
  ...Object.entries(PEOPLE).map(([who, n]) => ({ who: `${who}'s browser`, n, token: browserToken(n), browser: true })),
  ...Object.entries(PEOPLE).map(([who, n]) => ({ who: `${who}'s agent`, n, token: agentToken(n), browser: false })),
  { who: "someone signed out", n: 0, token: null, browser: false },
];

// ---- 1. Who can stage a file, and what they can do with their own
for (const p of everyone) {
  const person = Object.keys(PEOPLE).find((k) => PEOPLE[k] === p.n);
  const path = staged(p.n || 1);
  if (!(p.browser && MAY.includes(person))) {
    const tries = { "an upload": await upload(p.token, STAGING, path), "an upload over": await upload(p.token, STAGING, path, { "x-upsert": "true" }), "a resumable upload": await resumable(p.token, STAGING, path), "a link": await signUpload(p.token, STAGING, path) };
    check(Object.values(tries).every((r) => !ok(r)) && !stored(STAGING, path), `${p.who}: stages nothing, by upload, in pieces or by link`, tries);
    continue;
  }
  const up = await upload(p.token, STAGING, path);
  check(ok(up) && sql(`select owner from storage.objects where name = '${path}'`) === id(1, p.n), `${p.who}: stages a file of their own`, up);
  check(ok(await read(p.token, STAGING, path)), `${p.who}: reads it`);
  const listed = await list(p.token, `${id(1, p.n)}/site`);
  check(listed.json?.length === 1 && listed.json[0].created_at, `${p.who}: lists it, with its age`, listed);

  // Never replaced or moved.
  const v = version(STAGING, path);
  const over = { "upload again": await upload(p.token, STAGING, path), "upload over": await upload(p.token, STAGING, path, { "x-upsert": "true" }), replace: await replace(p.token, STAGING, path), "in pieces, over": await resumable(p.token, STAGING, path, { "x-upsert": "true" }), "link to replace": await signUpload(p.token, STAGING, path, { "x-upsert": "true" }) };
  check(Object.values(over).every((r) => !ok(r)) && version(STAGING, path) === v, `${p.who}: can't replace it`, over);
  const moved = [await between("move", p.token, [STAGING, path], [STAGING, staged(p.n)]), await between("move", p.token, [STAGING, path], ["photos", `ab/${randomUUID()}.heic`])];
  check(moved.every((r) => !ok(r)) && stored(STAGING, path), `${p.who}: can't move it`, moved);

  // Everyone else, at that file.
  const wrong = [];
  for (const o of everyone.filter((e) => e !== p)) {
    for (const [how, r] of Object.entries({
      read: await read(o.token, STAGING, path), "link to read": await signRead(o.token, STAGING, path),
      copy: await between("copy", o.token, [STAGING, path], ["photos", `ab/${randomUUID()}.heic`]), move: await between("move", o.token, [STAGING, path], ["photos", `ab/${randomUUID()}.heic`]),
      "upload over": await upload(o.token, STAGING, path, { "x-upsert": "true" }), replace: await replace(o.token, STAGING, path),
    })) if (ok(r)) wrong.push(`${o.who}: ${how}`);
    for (const prefix of ["", id(1, p.n), `${id(1, p.n)}/site`]) {
      const seen = await list(o.token, prefix);
      if (seen.json?.length) wrong.push(`${o.who}: lists "${prefix}"`);
    }
    await remove(o.token, STAGING, path);
    await removeOne(o.token, STAGING, path);
    if (version(STAGING, path) !== v) wrong.push(`${o.who}: changed or deleted it`);
    const planted = `${id(1, p.n)}/site/${randomUUID()}`;
    if (ok(await upload(o.token, STAGING, planted)) || stored(STAGING, planted)) wrong.push(`${o.who}: added beside it`);
  }
  check(wrong.length === 0, `${p.who}'s file: ${everyone.length - 1} others, their own agent included, can't read, list, copy, replace, delete or add beside it`, wrong);

  check(ok(await remove(p.token, STAGING, path)) && !stored(STAGING, path), `${p.who}: deletes it`);
}

// ---- 2. Only at that kind of path
{
  const mine = browserToken(1), uuid = randomUUID(), me = id(1, 1), none = stagedCount();
  const said = (path) => path.replace(new RegExp(uuid, "i"), "<uuid>").replace(me, "<own id>").replace(id(1, 2), "<someone else>");
  for (const path of [uuid, `${me}/${uuid}`, `${me}/other/${uuid}`, `${me}/site/photo.heic`, `${me}/site/${uuid}.heic`, `${me}/site/${uuid}/x`, `${me}/site/${uuid}x`, `site/${uuid}`, `x/${me}/site/${uuid}`, `${me}//site/${uuid}`, `${me}/site/%2e%2e/${uuid}`, `${id(1, 2)}/site/${uuid}`]) {
    const r = await upload(mine, STAGING, path);
    check(!ok(r) && stagedCount() === none, `a member stages nothing at ${said(path)}`, r);
  }
  for (const [what, r] of Object.entries({
    "a type that isn't a photo": await upload(mine, STAGING, staged(1), { "content-type": "text/html" }),
    "a file over 25 MB": await upload(mine, STAGING, staged(1), {}, Buffer.alloc(25 * 1024 * 1024 + 1, 1)),
  })) check(!ok(r) && stagedCount() === none, `the bucket still refuses ${what}`, r);
  check(ok(await upload(mine, STAGING, staged(1), {}, Buffer.alloc(25 * 1024 * 1024, 1))), "and takes exactly 25 MB");
}

// ---- 3. An agent's reserved photo stays the agent's, and the other way round
{
  const uuid = randomUUID(), path = `${id(1, 1)}/${uuid}`, disp = `aa/${uuid}.jpg`, thumb = `aa/${uuid}_thumb.jpg`;
  sql(`insert into agent_photo_uploads (id, profile_id, client_id, property_id, file_name, content_type, byte_size, staged_path, display_path, thumb_path)
    values ('${uuid}', '${id(1, 1)}', '${id("e", 1)}', '${id(2, 1)}', 'a.heic', 'image/heic', ${file.length}, '${path}', '${disp}', '${thumb}')`);
  const link = await signUpload(agentToken(1), STAGING, path);
  const put = await call(null, "PUT", link.json?.url ?? "/", file, HEIC);
  check(ok(link) && ok(put) && stored(STAGING, path), "an agent still stages its reserved photo through its link", { link, put });
  const theirs = browserToken(1);
  await remove(theirs, STAGING, path);
  check(!ok(await read(theirs, STAGING, path)) && !ok(await upload(theirs, STAGING, `${id(1, 1)}/${randomUUID()}`)) && stored(STAGING, path), "the person's browser still can't read, delete or add one");
  check(ok(await read(agentToken(1), STAGING, path)) && ok(await remove(agentToken(1), STAGING, path)), "the agent still reads and deletes it");
}

// ---- 4. Someone deactivated, or made a guest, with a file waiting
for (const [what, change, undo] of [["deactivated", "deactivated_at = now()", "deactivated_at = null"], ["made a guest", "role = 'guest'", "role = 'member'"]]) {
  const token = browserToken(9), path = staged(9);
  await upload(token, STAGING, path);
  const set = (s) => sql(`set session_replication_role = replica; update profiles set ${s} where id = '${id(1, 9)}'`);
  set(change);
  await remove(token, STAGING, path);
  check(!ok(await read(token, STAGING, path)) && !ok(await upload(token, STAGING, staged(9))) && stored(STAGING, path), `${what} with a file waiting: can't read it, delete it or add another`);
  set(undo);
  check(ok(await remove(token, STAGING, path)) && !stored(STAGING, path), "(and once that's undone, they can)");
}

// ---- 5. The photos bucket is as it was
{
  const mine = browserToken(1), path = `cd/${randomUUID()}.jpg`;
  check(ok(await upload(mine, "photos", path)) && ok(await replace(mine, "photos", path)) && ok(await remove(mine, "photos", path)), "a member still adds, replaces and deletes a photo of their own");
  check(!ok(await upload(browserToken(3), "photos", path)) && !ok(await upload(browserToken(6), "photos", path)) && !ok(await upload(agentToken(1), "photos", path)), "a guest, a deactivated member and an agent still add none");
}
drop();
console.log(`${count} checks, ${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
