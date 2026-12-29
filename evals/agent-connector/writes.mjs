// Agents change things only through the connector (PRD 43 s2c). For a guest, a
// member, a property admin and a site admin: their agent's token, used straight
// against the database's API, changes nothing in any table or through any
// function, and as a session cookie the site treats it as signed out. Their
// browser carries on. Run by parity.sh, last: it empties a table or two if the
// rule ever breaks. The full matrix is supabase/tests/prd43-s2c.sql.
import fs from "node:fs";
import { BASE, SUPABASE, agentToken, b64, browserToken, cookie, id, now, sql } from "./stack.mjs";

let failed = 0, count = 0;
function check(ok, name, extra) {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || extra === undefined ? "" : `  ${JSON.stringify(extra)}`}`);
}
const PEOPLE = { guest: 3, member: 1, "property admin": 9, "site admin": 2 };
// Parity ends by disconnecting the member's agent; connect it again.
sql(`insert into auth.sessions (id, user_id, oauth_client_id) values ('${id("b", 1)}', '${id(1, 1)}', '${id("e", 1)}') on conflict do nothing`);

const api = async (token, method, path, body) => {
  const res = await fetch(`${SUPABASE}/rest/v1/${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, apikey: "x", "content-type": "application/json", prefer: "count=exact" },
  });
  return { status: res.status, rows: res.headers.get("content-range")?.split("/")[1], text: await res.text() };
};
/** Every row in the database, as one value, but for the agents' own log. */
const world = () => sql(sql(`select 'select md5(' || string_agg(format('(select coalesce(string_agg(x::text, '''' order by x::text), '''') from %I.%I x)', schemaname, tablename), ' || ' order by schemaname, tablename) || ')'
  from pg_tables where schemaname in ('public', 'auth', 'storage') and tablename <> 'agent_tool_calls'`));

const TABLES = JSON.parse(sql(`select json_agg(json_build_object('name', c.relname, 'col',
    (select attname from pg_attribute a where a.attrelid = c.oid and attnum > 0 and not attisdropped and has_column_privilege('authenticated', c.oid, attnum, 'update') order by attnum limit 1),
    'key', (select attname from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0] where i.indrelid = c.oid and i.indisprimary)) order by c.relname)
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'agent_tool_calls'`));
const CALLS = {
  revoke_user_sessions: { p_user_id: id(1, 7) },
  admin_reset_strong_signin: { p_user_id: id(1, 7) },
  redeem_recovery_code: { p_code: "nope" },
  generate_recovery_codes: {},
  my_calendar_token: {},
  reset_my_calendar_token: {},
  save_booking: { p_action: "cancel", p_args: { booking_id: id(3, 1) } },
  save_change: [
    { p_tool: "submit_feedback", p_args: { message: "Hello", category: "idea" } },
    { p_tool: "invite_member", p_args: { email: "p43-zed@test.local", role: "member" } },
    { p_tool: "invite_guest", p_args: { email: "p43-4@test.local", property_id: id(2, 1) } },
    { p_tool: "set_property_status", p_args: { property_id: id(2, 1), status: "maintenance" } },
    { p_tool: "add_property_video", p_args: { property_id: id(2, 1), youtube_id: "ccccccccccc", title: "Cleaning the grill" } },
  ],
  place_self_in_tree: { p_claim_person_id: null, p_display_name: "New", p_family_branch: null, p_parent_ids: null, p_parent_names: null, p_spouse_id: null, p_spouse_name: null },
};

const before = world();
for (const [who, n] of Object.entries(PEOPLE)) {
  const token = agentToken(n);
  const through = [];
  for (const { name, col, key } of TABLES) {
    const row = JSON.parse(sql(`select coalesce((select to_jsonb(x) from ${name} x limit 1), '{}')`));
    delete row.id;
    // As someone would ask for a stay, so no booking rule answers first.
    if (name === "bookings") Object.assign(row, { requested_by: id(1, n), status: "pending", approved_by: null, approved_at: null });
    const added = await api(token, "POST", name, row);
    if (added.status !== 403) through.push([name, "add", added]);
    if (col) {
      const changed = await api(token, "PATCH", `${name}?${key}=not.is.null`, { [col]: row[col] ?? null });
      if (changed.status !== 403 && !(changed.status === 204 && changed.rows === "0")) through.push([name, "change", changed]);
    }
    const gone = await api(token, "DELETE", `${name}?${key}=not.is.null`);
    if (gone.status !== 403 && !(gone.status === 204 && gone.rows === "0")) through.push([name, "delete", gone]);
  }
  check(through.length === 0, `${who}'s agent: adds, changes and deletes nothing in ${TABLES.length} tables`, through);
  for (const [fn, args] of Object.entries(CALLS).flatMap(([f, a]) => [a].flat().map((x) => [f, x]))) {
    const r = await api(token, "POST", `rpc/${fn}`, args);
    // The member is on the tree already, so for them it does nothing.
    check(r.status === 403 || (fn === "place_self_in_tree" && n === 1 && r.status === 200), `${who}'s agent: ${fn}(${args.p_tool ?? ""}) is refused`, r);
  }
}
check(world() === before, "and nothing in the database is different");

// ---- The site itself
const CALENDAR = "/properties/p43-one/calendar";
const manifest = JSON.parse(fs.readFileSync(new URL("../../.next/server/server-reference-manifest.json", import.meta.url)));
const actionId = (name) => Object.entries(manifest.node).find(([, v]) => v.exportedName === name)[0];
async function ask(jar, day, path = CALENDAR) {
  const start = sql(`select current_date + ${day}`), end = sql(`select current_date + ${day + 1}`);
  const body = new FormData();
  for (const [k, v] of Object.entries({ start_date: start, end_date: end, guest_count: 1, notes: "" })) body.append(`_1_${k}`, String(v));
  body.append("0", JSON.stringify([id(2, 1), { status: "idle" }, "$K1"]));
  const res = await fetch(BASE + path, { method: "POST", redirect: "manual", body, headers: { "next-action": actionId("createBookingRequest"), accept: "text/x-component", cookie: jar } });
  return { status: res.status, saved: /"status":"saved"/.test(await res.text()) };
}
const open = async (jar, path) => {
  const res = await fetch(BASE + path, { redirect: "manual", headers: { cookie: jar } });
  return { status: res.status, to: res.headers.get("location") ?? "" };
};
/** The other shapes a session cookie can take. */
const shapes = (n, token) => {
  const plain = JSON.stringify({ access_token: token, refresh_token: "r", token_type: "bearer", expires_in: 3600, expires_at: now + 3600, user: { id: id(1, n) } });
  const value = `base64-${b64(JSON.parse(plain))}`;
  const cut = Math.ceil(value.length / 3);
  return {
    "as the site writes it": cookie(n, token),
    "in pieces": [0, 1, 2].map((i) => `sb-127-auth-token.${i}=${value.slice(i * cut, (i + 1) * cut)}`).join("; "),
    "as plain text": `sb-127-auth-token=${encodeURIComponent(plain)}`,
  };
};
for (const [who, n] of Object.entries(PEOPLE)) {
  for (const [shape, jar] of Object.entries(shapes(n, agentToken(n)))) {
    const page = await open(jar, "/properties");
    check(page.status === 307 && page.to.endsWith("/login"), `${who}'s agent token as a cookie, ${shape}: signed out`, page);
  }
  for (const [shape, jar] of Object.entries(shapes(n, browserToken(n)))) {
    const page = await open(jar, "/properties");
    check(!page.to.endsWith("/login") && page.status < 400, `${who}'s own browser, ${shape}: signed in`, page);
  }
}
const stays = () => sql("select count(*) from bookings");
const held = stays();
// The second path has an image's ending, which proxy.ts doesn't run for.
for (const path of [CALENDAR, "/properties/p43-one.png/calendar", "/properties/p43-one.png"]) {
  const r = await ask(cookie(1, agentToken(1)), 200, path);
  check(!r.saved && stays() === held, `member's agent token as a cookie: a form sent to ${path} saves nothing`, r);
}
const own = await ask(cookie(1), 200);
check(own.saved && Number(stays()) === Number(held) + 1, "the member's own browser: the same form saves", own);

console.log(`${count} checks, ${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
