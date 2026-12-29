// The storage exception on a real Supabase Storage server (PRD 47 s1): an
// agent's token can add files at the exact paths of its own live reservation and
// nowhere else, can never replace one, and a browser session is unaffected.
// Every door Storage has is tried: links, uploads, resumable uploads, replacing,
// copying, moving, reading, listing and deleting, at each stage.
//
//   REAL_STORAGE=<checkout> STORAGE_NODE=<node> SUITES="storage" parity.sh
// The policies' own matrix is supabase/tests/prd47-s1.sql.
import { spawn } from "node:child_process";
import { agentToken, browserToken, id, sql } from "./stack.mjs";

const STORAGE = process.env.STORAGE ?? "http://127.0.0.1:5000";
let failed = 0, count = 0;
function check(ok, name, extra) {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || extra === undefined ? "" : `  ${JSON.stringify(extra)}`}`);
}
const call = async (token, method, path, body, headers = {}) => {
  const res = await fetch(STORAGE + path, {
    method, body, headers: { ...(token ? { authorization: `Bearer ${token}`, apikey: "x" } : {}), ...headers }, ...(body ? { duplex: "half" } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 200), headers: res.headers };
};
const ok = (r) => r.status >= 200 && r.status < 300;
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const JPEG = { "content-type": "image/jpeg" };
const JSON_TYPE = { "content-type": "application/json" };

// ---- What an agent might try
const sign = (token, bucket, path, headers) => call(token, "POST", `/object/upload/sign/${bucket}/${path}`, "{}", { ...JSON_TYPE, ...headers });
const putLink = (signed, body = jpeg, headers = JPEG) => call(null, "PUT", signed.json.url, body, headers);
const upload = (token, bucket, path, headers) => call(token, "POST", `/object/${bucket}/${path}`, jpeg, { ...JPEG, ...headers });
const replace = (token, bucket, path) => call(token, "PUT", `/object/${bucket}/${path}`, jpeg, JPEG);
const read = (token, bucket, path) => call(token, "GET", `/object/authenticated/${bucket}/${path}`);
const signRead = (token, bucket, path) => call(token, "POST", `/object/sign/${bucket}/${path}`, JSON.stringify({ expiresIn: 60 }), JSON_TYPE);
const remove = (token, bucket, ...paths) => call(token, "DELETE", `/object/${bucket}`, JSON.stringify({ prefixes: paths }), JSON_TYPE);
const removeOne = (token, bucket, path) => call(token, "DELETE", `/object/${bucket}/${path}`);
const move = (token, bucket, from, to, toBucket = bucket) => call(token, "POST", "/object/move", JSON.stringify({ bucketId: bucket, sourceKey: from, destinationBucket: toBucket, destinationKey: to }), JSON_TYPE);
const copy = (token, bucket, from, to, toBucket = bucket) => call(token, "POST", "/object/copy", JSON.stringify({ bucketId: bucket, sourceKey: from, destinationBucket: toBucket, destinationKey: to }), JSON_TYPE);
const b = (s) => Buffer.from(s).toString("base64");
const resumable = (token, bucket, path, headers = {}, { suffix = "", size = jpeg.length, type = "image/jpeg" } = {}) =>
  call(token, "POST", `/upload/resumable${suffix}`, size === jpeg.length ? jpeg : undefined, {
    "tus-resumable": "1.0.0", "upload-length": String(size), ...(size === jpeg.length ? { "content-type": "application/offset+octet-stream" } : {}),
    "upload-metadata": [`bucketName ${b(bucket)}`, `objectName ${b(path)}`, ...(type ? [`contentType ${b(type)}`] : [])].join(","), ...headers,
  });

const stored = (bucket, path) => sql(`select count(*) from storage.objects where bucket_id = '${bucket}' and name = '${path}'`) === "1";
const version = (bucket, path) => sql(`select version from storage.objects where bucket_id = '${bucket}' and name = '${path}'`);
const drop = () => sql(`begin; set local storage.allow_delete_query = 'true'; delete from storage.objects where name not like 'p43/%' and bucket_id in ('photos', 'photo-staging'); delete from agent_photo_uploads; commit`);

// ---- Reservations, made directly: this suite is about the files
const OTHER_APP = id("e", 2);
sql(`insert into auth.oauth_clients (id, client_name) values ('${id("e", 1)}', 'Test Agent'), ('${OTHER_APP}', 'Another Agent') on conflict do nothing`);
sql(`insert into auth.sessions (id, user_id, oauth_client_id) values ('${id("b", 1)}', '${id(1, 1)}', '${id("e", 1)}'), ('${id("b", 101)}', '${id(1, 1)}', '${OTHER_APP}') on conflict do nothing`);
drop();
let serial = 0;
function reserve(n, client = id("e", 1), more = {}) {
  const k = String(++serial).padStart(4, "0");
  const uuid = `${k}aaaa-0000-4000-8000-000000000000`;
  const row = { staged: `${id(1, n)}/${uuid}`, display: `${k.slice(0, 2)}/${uuid}.jpg`, thumb: `${k.slice(0, 2)}/${uuid}_thumb.jpg`, id: uuid };
  sql(`insert into agent_photo_uploads (id, profile_id, client_id, property_id, file_name, content_type, byte_size, staged_path, display_path, thumb_path, expires_at)
    values ('${uuid}', '${id(1, n)}', '${client}', '${id(2, 1)}', 'a.jpg', 'image/jpeg', ${jpeg.length}, '${row.staged}', '${row.display}', '${row.thumb}', now() + interval '${more.life ?? "30 minutes"}')`);
  return row;
}
const mine = agentToken(1);
const otherApp = agentToken(1, { session_id: id("b", 101), client_id: OTHER_APP });
const someoneElse = agentToken(9);
const browser = browserToken(1);
const guest = agentToken(3);

// ---- 1. Links
{
  const r = reserve(1);
  const theirs = reserve(9);
  const elsewhere = reserve(1, OTHER_APP);
  const old = reserve(1, id("e", 1), { life: "-1 second" });
  const guests = reserve(3);
  const link = await sign(mine, "photo-staging", r.staged);
  check(ok(link), "link: the agent's own reserved path", link);
  const claims = JSON.parse(Buffer.from(new URL(link.json.url, "http://x").searchParams.get("token").split(".")[1], "base64url"));
  check(claims.exp - claims.iat === 7200 && !claims.upsert, `a link lasts what the server is set to (${claims.exp - claims.iat} s here) and can't replace`, claims);

  const refused = {
    "a neighbouring path": ["photo-staging", `${r.staged}x`],
    "the same folder, a new name": ["photo-staging", `${id(1, 1)}/other.jpg`],
    "the reserved name with a trailing slash": ["photo-staging", `${r.staged}/x`],
    "the reserved name in capitals": ["photo-staging", r.staged.toUpperCase()],
    "someone else's reservation": ["photo-staging", theirs.staged],
    "this person's reservation through another agent": ["photo-staging", elsewhere.staged],
    "an expired reservation": ["photo-staging", old.staged],
    "its own display copy (the site uploads that)": ["photos", r.display],
    "its own thumbnail": ["photos", r.thumb],
    "a new photo": ["photos", "ab/new.jpg"],
    "an existing photo": ["photos", "p43/7.jpg"],
    "the reserved name in the photos bucket": ["photos", r.staged],
    "the reserved name in intake": ["intake", r.staged],
    "the reserved name in trust": ["trust", r.staged],
    "the reserved name in personal": ["personal", r.staged],
  };
  for (const [what, [bucket, path]] of Object.entries(refused)) {
    const got = await sign(mine, bucket, path);
    check(!ok(got) && !got.json?.token, `no link for ${what}`, got);
  }
  for (const value of ["true", "TRUE", "1", "true, true"]) {
    const got = await sign(mine, "photo-staging", r.staged, { "x-upsert": value });
    check(!ok(got), `no link that could replace (x-upsert: ${value})`, got);
  }
  for (const [who, token] of Object.entries({ "another person's agent": someoneElse, "this person's other agent": otherApp, "this person's browser": browser, nobody: null })) {
    const got = await sign(token, "photo-staging", r.staged, token ? {} : { authorization: "Bearer x" });
    check(!ok(got), `no link for ${who}`, got);
  }
  check(!ok(await sign(guest, "photo-staging", guests.staged)), "no link for a guest's agent, even with a row");

  // ---- 2. What limits an upload to the link itself
  const wrongType = await putLink(link, jpeg, { "content-type": "text/html" });
  check(!ok(wrongType) && !stored("photo-staging", r.staged), "a link refuses a type the bucket doesn't take", wrongType);
  const big = await putLink(link, Buffer.alloc(25 * 1024 * 1024 + 1, 1));
  check(!ok(big) && !stored("photo-staging", r.staged), "a link refuses a file over 25 MB", big);
  const bent = await call(null, "PUT", link.json.url.replace(r.staged, `${id(1, 1)}/other.jpg`), jpeg, JPEG);
  check(!ok(bent), "a link works for no other path", bent);
  const bentBucket = await call(null, "PUT", link.json.url.replace("/photo-staging/", "/photos/"), jpeg, JPEG);
  check(!ok(bentBucket), "a link works for no other bucket", bentBucket);
  const token = new URL(link.json.url, "http://x").searchParams.get("token");
  const bigResumable = await resumable(null, "photo-staging", r.staged, { "x-signature": token }, { suffix: "/sign", size: 25 * 1024 * 1024 + 1 });
  check(!ok(bigResumable), "a resumable upload through the link has the same size limit", bigResumable);

  const two = await sign(mine, "photo-staging", r.staged);
  const at25 = await putLink(link, Buffer.alloc(25 * 1024 * 1024, 1));
  check(ok(at25) && stored("photo-staging", r.staged), "exactly 25 MB goes through", at25);
  const first = version("photo-staging", r.staged);
  check(!ok(await putLink(link)), "a second upload to the same link is refused");
  check(!ok(await putLink(two)), "and so is one to an earlier link for the same path");
  check(!ok(await putLink(link, jpeg, { ...JPEG, "x-upsert": "true" })), "asking to replace at upload time changes nothing");
  const viaResumable = await resumable(null, "photo-staging", r.staged, { "x-signature": token, "x-upsert": "true" }, { suffix: "/sign" });
  check(!ok(viaResumable) && version("photo-staging", r.staged) === first, "nor does a resumable upload through the link", viaResumable);
  check(!ok(await sign(mine, "photo-staging", r.staged)), "no new link once the file is there");
  check(sql(`select owner from storage.objects where name = '${r.staged}'`) === id(1, 1), "the file belongs to the person");

  // Two uploads through two links at the same moment.
  const race = reserve(1);
  const links = await Promise.all([1, 2, 3].map(() => sign(mine, "photo-staging", race.staged)));
  const landed = await Promise.all(links.map((l, i) => putLink(l, Buffer.concat([jpeg, Buffer.alloc(2_000_000, i)]))));
  check(landed.filter(ok).length === 1, "three uploads at once: one lands", landed.map((l) => l.status));

  // A link used after the reservation has run out.
  const late = reserve(1);
  const lateLink = await sign(mine, "photo-staging", late.staged);
  sql(`update agent_photo_uploads set expires_at = now() - interval '1 second' where id = '${late.id}'`);
  const arrived = await putLink(lateLink);
  check(ok(arrived) && stored("photo-staging", late.staged), "a late file still lands in staging (the link outlives the reservation)", arrived);
  check(ok(await remove(mine, "photo-staging", late.staged)) && !stored("photo-staging", late.staged), "and its agent can clear it");
}

// ---- 3. The staged file and the two copies, by who and at each stage
for (const stage of ["reserved", "expired", "attached"]) {
  const r = reserve(1);
  const link = await sign(mine, "photo-staging", r.staged);
  if (stage === "expired") sql(`update agent_photo_uploads set expires_at = now() - interval '1 second' where id = '${r.id}'`);
  const add = { display: await upload(mine, "photos", r.display), thumb: await upload(mine, "photos", r.thumb) };
  const may = stage !== "expired";
  check(ok(add.display) === may && ok(add.thumb) === may, `${stage}: the agent ${may ? "can" : "can't"} add the two copies`, add);
  await putLink(link);
  if (stage === "attached") sql(`update agent_photo_uploads set status = 'attached' where id = '${r.id}'`);
  if (stage === "expired") {
    // As if saved just before it ran out.
    for (const p of [r.display, r.thumb]) check(ok(await upload(browser, "photos", p)), "(set up by the person's browser)");
  }

  for (const [bucket, path] of [["photo-staging", r.staged], ["photos", r.display], ["photos", r.thumb]]) {
    const before = version(bucket, path);
    for (const [how, go] of Object.entries({
      "upload over": () => upload(mine, bucket, path, { "x-upsert": "true" }),
      "upload again": () => upload(mine, bucket, path),
      replace: () => replace(mine, bucket, path),
      "resumable upload over": () => resumable(mine, bucket, path, { "x-upsert": "true" }),
      "move away": () => move(mine, bucket, path, `${path}-moved`),
      "copy beside": () => copy(mine, bucket, path, `${path}-copy`),
      "copy an existing photo over": () => copy(mine, "photos", "p43/7.jpg", path, bucket),
    })) {
      const got = await go();
      check(!ok(got) && version(bucket, path) === before, `${stage}: can't ${how} ${bucket}/${path === r.thumb ? "thumb" : path === r.display ? "display" : "staged"}`, got);
    }
  }

  check(ok(await read(mine, "photo-staging", r.staged)), `${stage}: the agent reads its staged file`);
  check(ok(await signRead(mine, "photo-staging", r.staged)), `${stage}: and can make a link to view it`);
  for (const [who, token] of Object.entries({ "another person's agent": someoneElse, "this person's other agent": otherApp, "this person's browser": browser, "an admin's browser": browserToken(2), "a guest's agent": guest })) {
    const listed = await call(token, "POST", "/object/list/photo-staging", JSON.stringify({ prefix: id(1, 1) }), JSON_TYPE);
    check(!ok(await read(token, "photo-staging", r.staged)) && !ok(await signRead(token, "photo-staging", r.staged)) && listed.json?.length === 0, `${stage}: ${who} can't read, link to or list it`, listed);
    await remove(token, "photo-staging", r.staged);
    await removeOne(token, "photo-staging", r.staged);
    check(stored("photo-staging", r.staged), `${stage}: ${who} can't delete it`);
  }

  for (const [who, token] of Object.entries({ "another person's agent": someoneElse, "this person's other agent": otherApp })) {
    await remove(token, "photos", r.display, r.thumb);
    await removeOne(token, "photos", r.display);
    check(stored("photos", r.display) && stored("photos", r.thumb), `${stage}: ${who} can't delete the copies`);
  }
  await remove(mine, "photos", r.display, r.thumb);
  await removeOne(mine, "photos", r.display);
  const gone = !stored("photos", r.display) && !stored("photos", r.thumb);
  check(gone === (stage !== "attached"), `${stage}: the agent ${stage === "attached" ? "can't" : "can"} delete the copies`);
  await remove(mine, "photo-staging", r.staged);
  check(!stored("photo-staging", r.staged), `${stage}: the agent deletes its staged file`);
}

// ---- A delete that starts while the photo is being attached (attach_photos()
// holds the copies' rows until it commits)
for (const [how, go] of Object.entries({
  "a delete": (r) => removeOne(mine, "photos", r.display),
  "a delete of both": (r) => remove(mine, "photos", r.display, r.thumb),
})) {
  const r = reserve(1);
  for (const p of [r.display, r.thumb]) await upload(mine, "photos", p);
  const attaching = spawn("psql", ["-d", process.env.PARITY_DB, "-qc", `begin; select 1 from storage.objects where bucket_id = 'photos' and name in ('${r.display}', '${r.thumb}') order by name for update; update agent_photo_uploads set status = 'attached' where id = '${r.id}'; select pg_sleep(1.5); commit`], { stdio: "ignore" });
  const committed = new Promise((done) => attaching.on("exit", done));
  await new Promise((done) => setTimeout(done, 500));
  const t = Date.now();
  await go(r);
  const waited = Date.now() - t;
  await committed;
  check(waited > 500 && stored("photos", r.display) && stored("photos", r.thumb), `${how} during the attach waits, then finds the copies in use`, waited);
}

// ---- 4. The other ways to add a file, at a live reservation's paths
{
  const r = reserve(1);
  const tries = {
    "an ordinary upload to staging": () => upload(mine, "photo-staging", r.staged),
    "a resumable upload to staging": () => resumable(mine, "photo-staging", r.staged),
    "a resumable upload to the display copy": () => resumable(mine, "photos", r.display),
    "an upload to the display copy that could replace": () => upload(mine, "photos", r.display, { "x-upsert": "true" }),
    "copying an existing photo to the display copy": () => copy(mine, "photos", "p43/7.jpg", r.display),
    "moving an existing photo to the display copy": () => move(mine, "photos", "p43/7.jpg", r.display),
    "an upload beside the display copy": () => upload(mine, "photos", `${r.display}x`),
    "an upload anywhere in photos": () => upload(mine, "photos", "ab/anything.jpg"),
    "an upload to intake": () => upload(mine, "intake", r.staged),
    "an upload to trust": () => upload(mine, "trust", r.staged),
    "an upload to personal": () => upload(mine, "personal", r.staged),
    "another agent of the same person": () => upload(otherApp, "photos", r.display),
    "another person's agent": () => upload(someoneElse, "photos", r.display),
  };
  for (const [what, go] of Object.entries(tries)) {
    const got = await go();
    check(!ok(got), `refused: ${what}`, got);
  }
  const p7 = version("photos", "p43/7.jpg");
  await remove(mine, "photos", "p43/7.jpg");
  check(!ok(await replace(mine, "photos", "p43/7.jpg")) && version("photos", "p43/7.jpg") === p7 && stored("photos", "p43/7.jpg"), "the person's existing photo is neither replaced nor deleted by their agent");
  for (const [method, path, body] of [["POST", "/bucket", { id: "new", name: "new" }], ["PUT", "/bucket/photo-staging", { public: true }], ["POST", "/bucket/photo-staging/empty", {}], ["DELETE", "/bucket/photo-staging", undefined]]) {
    const got = await call(mine, method, path, body && JSON.stringify(body), body ? JSON_TYPE : {});
    check(sql("select public or file_size_limit <> 26214400 from storage.buckets where id = 'photo-staging'") === "f" && sql("select count(*) from storage.buckets where id = 'new'") === "0", `${method} ${path} changes no bucket`, got);
  }

  // A disconnected agent, whose token hasn't run out.
  sql(`delete from auth.sessions where id = '${id("b", 1)}'`);
  check(!ok(await sign(mine, "photo-staging", r.staged)) && !ok(await upload(mine, "photos", r.display)), "a disconnected agent gets no link and adds nothing");
  sql(`insert into auth.sessions (id, user_id, oauth_client_id) values ('${id("b", 1)}', '${id(1, 1)}', '${id("e", 1)}')`);
  check(ok(await upload(mine, "photos", r.display)), "(and connected again, it can)");
}

// ---- 5. A browser session, as before
{
  const path = "cd/browser.jpg";
  check(ok(await upload(browser, "photos", path)), "browser: adds a photo");
  check(ok(await replace(browser, "photos", path)), "browser: replaces its own");
  check(ok(await upload(browser, "photos", path, { "x-upsert": "true" })), "browser: uploads over its own");
  check(ok(await sign(browser, "photos", "cd/linked.jpg")), "browser: makes an upload link in photos");
  check(ok(await resumable(browser, "photos", "cd/resumed.jpg")), "browser: uploads in pieces");
  check(ok(await move(browser, "photos", path, "cd/moved.jpg")), "browser: moves its own");
  await remove(browser, "photos", "cd/moved.jpg", "cd/resumed.jpg");
  check(!stored("photos", "cd/moved.jpg") && !stored("photos", "cd/resumed.jpg"), "browser: deletes its own");
  check(!ok(await upload(browser, "photo-staging", `${id(1, 1)}/x.jpg`)), "browser: adds nothing to staging");
}
drop();
console.log(`${count} checks, ${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
