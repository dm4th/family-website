// Invitations, guest access and a property's status (PRD 43 s3): the same change
// through a tool and through the site's own action leaves the same rows, history
// and emails. Then what only the tools have: previews, confirmations, repeats and
// failures, and what an agent may never do. Run by parity.sh. Email goes to the
// shim's outbox, never to anyone.
import fs from "node:fs";
import { BASE, SUPABASE, agentToken, browserToken, cookie, id, rpc, sql } from "./stack.mjs";

let failed = 0, count = 0;
function check(ok, name, extra) {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || extra === undefined ? "" : `  ${JSON.stringify(extra)}`}`);
}
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The notice to administrators is kept apart from the emails the site sends too.
const NOTICE = "An agent invited a new family member";
let notices = [];
const outbox = async (down = false) => (await fetch(`${SUPABASE}/__outbox${down ? "?down=1" : ""}`)).json();
const direct = (token, path, init = {}) => fetch(`${SUPABASE}/rest/v1/${path}`, {
  ...init, headers: { authorization: `Bearer ${token}`, apikey: "x", "content-type": "application/json", prefer: "return=representation" },
});
const said = []; // every answer an agent got
async function call(n, name, args) {
  const { result, text } = await rpc(agentToken(n), "tools/call", { name, arguments: args });
  said.push(text);
  return { ...result?.structuredContent, isError: result?.isError === true, text };
}
/** Preview, then confirm. A refused preview is the answer. */
async function viaTool(n, name, args) {
  const preview = await call(n, name, args);
  if (preview.outcome !== "preview") return { preview, done: preview };
  return { preview, done: await call(n, name, { ...args, confirm_token: preview.confirm_token }) };
}
const manifest = JSON.parse(fs.readFileSync(new URL("../../.next/server/server-reference-manifest.json", import.meta.url)));
const actionId = (name) => Object.entries(manifest.node).find(([, v]) => v.exportedName === name)[0];
/** Call a page's own form action, as this person's browser does. */
async function viaSite(n, path, action, bound, fields) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(`_1_${k}`, String(v));
  body.append("0", JSON.stringify([...bound, { status: "idle" }, "$K1"]));
  const res = await fetch(BASE + path, { method: "POST", body, headers: { "next-action": actionId(action), accept: "text/x-component", cookie: cookie(n) } });
  const text = await res.text();
  const status = text.match(/"status":"(created|granted|invited|error)"/)?.[1] ?? "none";
  const message = text.match(/"message":"((?:[^"\\]|\\.)*)"/)?.[1].replace(/\\(.)/g, "$1");
  return { status, message, emailed: /"emailed":true/.test(text), needsStrong: /"needsStrong":true/.test(text), http: res.status, ...(status === "none" ? { text: text.slice(0, 300) } : {}) };
}
/** The Admin page's status menu: a plain call, which throws when it's refused. */
async function setStatus(n, path, property, status) {
  const res = await fetch(BASE + path, { method: "POST", body: JSON.stringify([property, status]), headers: { "next-action": actionId("setPropertyStatus"), "content-type": "text/plain;charset=UTF-8", accept: "text/x-component", cookie: cookie(n) } });
  // Thrown by the action, it comes back in the answer as an error row.
  const refused = /^\w+:E\{/m.test(await res.text());
  return { ok: res.status < 400 && !refused, http: res.status };
}

// ---- Resetting, and what a change leaves
const P1 = id(2, 1), P2 = id(2, 2), STAY = id(3, 1), NEW = "p43-new@test.local";
sql("drop table if exists kept_guests; create table kept_guests as select * from property_guests");
function clear() {
  sql(`delete from invitations; delete from revisions where entity_type <> 'booking';
       delete from property_guests; insert into property_guests select * from kept_guests;
       set session_replication_role = replica;
       update properties set status = case id when '${P1}' then 'active' when '${P2}' then 'maintenance' else 'inactive' end, updated_by = null;
       update profiles set deactivated_at = null where id = '${id(1, 1)}'`);
}
async function left() {
  const mail = await outbox();
  notices = mail.filter((m) => m.subject === NOTICE);
  const all = (t) => JSON.parse(sql(`select coalesce(json_agg(to_jsonb(x) - '{created_at,updated_at}'::text[] order by to_jsonb(x)::text), '[]') from ${t} x`));
  return {
    rows: [all("property_guests"), all("properties"), all("bookings"), all("profiles"),
      // The end date to the day; the id and token are made at random.
      JSON.parse(sql(`select coalesce(json_agg(to_jsonb(x) - '{id,token,created_at,expires_at}'::text[] || jsonb_build_object('lasts', x.expires_at::date - current_date) order by email), '[]') from invitations x`))],
    history: JSON.parse(sql(`select coalesce(json_agg(jsonb_build_object('by', changed_by, 'type', entity_type, 'diff', diff) order by created_at), '[]') from revisions where entity_type <> 'booking'`)),
    via: sql(`select string_agg(distinct coalesce(via_agent, '-'), ',') from revisions where entity_type <> 'booking'`),
    mail: mail.filter((m) => m.subject !== NOTICE).sort((a, b) => String(a.to).localeCompare(String(b.to))),
  };
}
sql(`insert into auth.oauth_clients values ('${id("e", 1)}', 'Test Agent') on conflict do nothing;
     insert into auth.sessions (id, user_id, oauth_client_id) values ('${id("b", 1)}', '${id(1, 1)}', '${id("e", 1)}') on conflict do nothing`);
await outbox();

// ---- One change, both ways
const PAGE = "/properties/p43-one";
const invited = (role, extra = {}) => ({ email: NEW, role, ...extra });
const BOTH = [
  ["invites a member", ["createInvitation", "/invite", [], invited("member", { relation_to_inviter: "other", relation_note: " My cousin " })], ["invite_member", { email: NEW, relation: "other", relation_note: " My cousin " }]],
  ["invites a member, oddly typed", ["createInvitation", "/invite", [], { email: "  P43-New@Test.LOCAL ", role: "member" }], ["invite_member", { email: "  P43-New@Test.LOCAL " }]],
  ["invites a guest", ["createInvitation", "/invite", [], invited("guest", { grant_property_id: P1 })], ["invite_guest", { email: NEW, property: "p43-one" }]],
  ["invites a guest for a stay", ["createInvitation", "/invite", [], invited("guest", { grant_property_id: P1, booking_id: STAY })], ["invite_guest", { email: NEW, property: "p43-one", booking_id: STAY }]],
  ["invites a guest from the property's page", ["grantGuestAccess", PAGE, [P1, "p43-one"], { email: NEW, booking_id: STAY }], ["invite_guest", { email: NEW, property: "p43-one", booking_id: STAY }], "other email"],
  ["lets in a guest who has an account", ["grantGuestAccess", PAGE, [P1, "p43-one"], { email: "p43-4@test.local", booking_id: STAY }], ["invite_guest", { email: "p43-4@test.local", property: "p43-one", booking_id: STAY }]],
  ["gives no email address", ["createInvitation", "/invite", [], invited("member", { email: "nobody" })], ["invite_member", { email: "nobody" }], "refused"],
  ["names another property's stay", ["grantGuestAccess", PAGE, [P1, "p43-one"], { email: NEW, booking_id: id(3, 3) }], ["invite_guest", { email: NEW, property: "p43-one", booking_id: id(3, 3) }], "refused"],
  ["names another property's stay on the form", ["createInvitation", "/invite", [], invited("guest", { grant_property_id: P1, booking_id: id(3, 3) })], ["invite_guest", { email: NEW, property: "p43-one", booking_id: id(3, 3) }], "refused"],
];
for (const [who, n] of Object.entries({ member: 1, "property admin": 9, "site admin": 2 })) {
  for (const [what, [action, path, bound, fields], [tool, args], how] of BOTH) {
    clear(); await outbox();
    const a = await viaSite(n, path, action, bound, fields); const site = await left(); const bySite = notices.length;
    clear();
    const b = await viaTool(n, tool, args); const agent = await left();
    const told = tool === "invite_member" && how !== "refused" ? 1 : 0;
    check(bySite === 0 && notices.length === told && notices.every((m) => equal(m.to, ["p43-2@test.local"])), `${who} ${what}: ${told ? "administrators are told about the agent's, not the site's" : "administrators aren't emailed"}`, notices);
    check(how === "refused" ? a.status === "error" && b.done.isError && a.message === b.done.message : ["created", "granted", "invited"].includes(a.status) && b.done.outcome === "done",
      `${who} ${what}: ${how === "refused" ? "refused both ways, in the same words" : "done both ways"}`, { a, b: b.done });
    check(equal(site.rows, agent.rows) && equal(site.history, agent.history) && agent.history.length === (how === "refused" ? 0 : 1) && !JSON.stringify(agent.history).includes("@"), `${who} ${what}: same rows and history, with no address in the history`, { site, agent });
    if (how === "other email") {
      check(site.mail.length === 1 && site.mail[0].subject === "(sign-in link)" && equal(site.mail[0].to, [NEW]), `${who} ${what}: the page still sends a sign-in link`, site.mail);
      check(agent.mail.length === 1 && agent.mail[0].subject.startsWith("You're invited") && equal(agent.mail[0].to, [NEW]), `${who} ${what}: the tool sends the invitation email`, agent.mail);
    } else check(equal(site.mail, agent.mail) && agent.mail.length === (how === "refused" || b.done.result === "access_given" ? 0 : 1), `${who} ${what}: same emails (${agent.mail.length})`, { site: site.mail, agent: agent.mail });
    if (how !== "refused") check(site.via === "-" && agent.via === "Test Agent", `${who} ${what}: history says "via Test Agent" for the tool only`, [site.via, agent.via]);
  }
  for (const [property, slug, from] of [[P1, "p43-one", "active"], [P2, "p43-two", "maintenance"]]) {
    for (const [to, db] of [["active", "active"], ["maintenance", "maintenance"], ["retired", "inactive"]]) {
      clear();
      const a = await setStatus(n, "/properties", property, db); const site = await left();
      clear();
      const b = await viaTool(n, "set_property_status", { property: slug, status: to }); const agent = await left();
      const may = n === 2 || (n === 9 && property === P1), same = from === db;
      check(a.ok === may && (b.done.outcome === "done") === (may && !same) && equal(site.rows, agent.rows) && equal(site.history, agent.history) && agent.history.length === (may && !same ? 1 : 0) && !agent.mail.length && !site.mail.length,
        `${who} sets ${slug} to ${to}: ${!may ? "refused both ways" : same ? "nothing to change" : "same rows and history"}`, { a, b: b.done, site: site.history, agent: agent.history });
    }
  }
}
clear();
for (const [name, args] of [["invite_member", { email: NEW }], ["invite_guest", { email: NEW, property: "p43-one" }], ["set_property_status", { property: "p43-one", status: "retired" }]]) {
  const r = await call(3, name, args);
  check(!r.outcome && !r.confirm_token, `guest: ${name} isn't there to call`, r.text.slice(0, 200));
}
const untried = await left();
const guestTries = [await viaSite(3, PAGE, "createInvitation", [], invited("member")), await viaSite(3, PAGE, "grantGuestAccess", [P1, "p43-one"], { email: NEW }), await setStatus(3, PAGE, P1, "inactive")];
// The first and last aren't on any page a guest can open, so they may get no words back.
check(!guestTries.some((r) => ["created", "granted", "invited"].includes(r.status)) && equal(await left(), untried), "guest: the site refuses all three", guestTries);

// ---- Administrators: on the site only
let r = await viaSite(2, "/admin", "createInvitation", [], invited("admin"));
check(r.status === "error" && r.needsStrong && /^Inviting an administrator needs a check/.test(r.message), "site: inviting an administrator still asks to confirm it's you", r);
r = await viaSite(1, "/invite", "createInvitation", [], invited("admin"));
check(r.status === "error" && !r.needsStrong && r.message === "Only an admin can invite a new admin.", "site: a member still can't", r);
r = await viaSite(2, "/admin", "createInvitation", [], invited("guest"));
check(r.message === "Pick a property to grant the guest access to.", "site: a guest still needs a property", r);
for (const n of [1, 2]) {
  // The tool has no role to give; a role sent anyway changes nothing.
  r = await call(n, "invite_member", { email: NEW, role: "admin" });
  check(r.isError || r.role === "Family member", `${n === 2 ? "site admin" : "member"}'s agent: a role in the request isn't used`, r);
  const res = await direct(agentToken(n), "rpc/agent_change", { method: "POST", body: JSON.stringify({ p_tool: "invite_member", p_args: { email: NEW, role: "admin" } }) });
  const answer = await res.json();
  check(answer.outcome === "refused" && /can't invite an administrator/.test(answer.message) && !answer.confirm_token, `${n === 2 ? "site admin" : "member"}'s agent, straight to the database: refused there too`, answer);
}
check((await left()).rows[4].length === 0, "and no one was invited");

// ---- What the previews say
clear(); await outbox();
let p = await call(1, "invite_member", { email: NEW, relation: "sibling" });
check(p.nothing_changed_yet && /^An invitation is made/.test(p.will_happen) && p.invite === NEW && p.role === "Family member" && equal(p.emails_go_to, [NEW]) && p.relation_to_this_member === "sibling" && p.they_can_see.startsWith("Everything a family member can"), "member preview: who, as what, what they'll see, and the email", p);
check(/administrators get an email/.test(p.administrators_are_told) && !p.text.includes("p43-2@"), "member preview: says administrators are told, without their addresses", p);
p = await call(1, "invite_guest", { email: NEW, property: "p43-one", booking_id: STAY });
check(/^An invitation is made/.test(p.will_happen) && p.property.name === "Property One" && p.stay.booking_id === STAY && p.stay_booked_by.text === "Mia Member" && equal(p.emails_go_to, [NEW]) && p.they_can_see.startsWith("That property's page"), "guest preview, no account: an invitation, the property, the stay and the email", p);
check(!p.administrators_are_told, "guest preview: no word of administrators, who aren't told", p);
p = await call(1, "invite_guest", { email: "P43-4@test.local", property: "p43-one" });
check(/access to the property at once/.test(p.will_happen) && p.account_name.text === "Nora Nogrant" && equal(p.emails_go_to, []) && /No email/.test(p.about_the_email) && !p.stay, "guest preview, with an account: access at once, no email", p);
p = await call(9, "set_property_status", { property: "p43-one", status: "retired" });
check(/from active to retired/.test(p.will_happen) && /Nobody can book it/.test(p.means_for_bookings) && p.stays_already_there.approved === 2 && p.stays_already_there.waiting === 2 && equal(p.stays_already_there.list.map((s) => s.booking_id), [id(3, 1), id(3, 2), id(3, 5), id(3, 8)]) && p.stays_already_there.list[0].booked_by.text === "Mia Member" && /only be declined or cancelled/.test(p.stays_already_there.what_happens), "retired preview: what it means, upcoming stays and waiting requests", p);
p = await call(9, "set_property_status", { property: "p43-one", status: "maintenance" });
check(/every request waits for an admin/.test(p.means_for_bookings) && /Approved stays are kept/.test(p.stays_already_there.what_happens), "maintenance preview: what it means", p);
p = await call(2, "set_property_status", { property: "p43-three", status: "active" });
check(/from retired to active/.test(p.will_happen) && p.stays_already_there.list.length === 0 && /no upcoming stays/.test(p.stays_already_there.what_happens), "active preview, nothing booked", p);

// ---- Agents don't invite people who are here, or were
for (const [what, tool, args, says] of [
  ["a member", "invite_member", { email: "p43-9@test.local" }, /already a member/],
  ["a guest as a member", "invite_member", { email: "p43-4@test.local" }, /already has a guest account/],
  ["a member as a guest", "invite_guest", { email: "p43-1@test.local", property: "p43-one" }, /already a member/],
  ["someone whose account is off", "invite_member", { email: "p43-6@test.local" }, /turned off/],
  ["someone whose account is off, as a guest", "invite_guest", { email: "p43-6@test.local", property: "p43-one" }, /turned off/],
  ["a guest who's on the list", "invite_guest", { email: "p43-3@test.local", property: "p43-one" }, /already on this property/],
  ["for a cancelled stay", "invite_guest", { email: NEW, property: "p43-one", booking_id: id(3, 6) }, /over, cancelled or declined/],
]) {
  r = await call(2, tool, args);
  check(r.error === "refused" && says.test(r.message) && !r.confirm_token, `inviting ${what}: refused, and says why`, r);
}

// ---- Confirmations, repeats, failures: for every tool
const TOOLS = [
  ["invite_member", { email: NEW }, { email: "p43-other@test.local" }, "invitations", 1],
  ["invite_guest", { email: NEW, property: "p43-one", booking_id: STAY }, { property: "p43-two", booking_id: undefined }, "invitations", 1],
  ["invite_guest", { email: "p43-4@test.local", property: "p43-one" }, { email: "p43-5@test.local", property: "p43-two" }, "property_guests", 0],
  ["set_property_status", { property: "p43-one", status: "maintenance" }, { status: "retired" }, "properties", 0],
];
for (const [tool, args, altered, table, mails] of TOOLS) {
  const name = tool === "invite_guest" ? `${tool} (${mails ? "invitation" : "access at once"})` : tool;
  const n = 9, other = 2; // a member who runs Property One; and a site admin
  clear(); await outbox();
  const start = await left();
  const untouched = async () => equal(await left(), start) && notices.length === 0;
  const told = tool === "invite_member" ? 1 : 0;
  p = await call(n, tool, args);
  check(p.nothing_changed_yet && await untouched(), `${name}: a preview changes nothing and emails no one`, p);
  const token = p.confirm_token;
  const tries = [await call(n, tool, { ...args, ...altered, confirm_token: token }), await call(other, tool, { ...args, confirm_token: token }), await call(n, tool, { ...args, confirm_token: "a".repeat(64) })];
  check(tries.every((t) => t.error === "refused") && await untouched(), `${name}: altered, borrowed and made-up confirmations are refused`, tries);
  sql(`create function no_log() returns trigger language plpgsql as 'begin raise exception ''down''; end'; create trigger no_log before insert on agent_tool_calls for each row execute function no_log()`);
  r = await call(n, tool, { ...args, confirm_token: token });
  sql("drop trigger no_log on agent_tool_calls; drop function no_log()");
  check(r.isError && await untouched(), `${name}: log down, nothing written and no email`, r);
  const three = await Promise.all([0, 1, 2].map(() => call(n, tool, { ...args, confirm_token: token })));
  const after = await left();
  check(three.every((t) => t.outcome === "done") && three.filter((t) => !t.already_done).length === 1 && after.history.length === 1 && after.mail.length === mails && notices.length === told,
    `${name}: three confirmed calls at once make one change, ${mails} email${mails === 1 ? "" : "s"}`, { three, history: after.history, mail: after.mail.length });
  r = await call(n, tool, { ...args, confirm_token: token });
  check(r.already_done === true && equal(await left(), { ...after, mail: [] }) && notices.length === 0 && r.emails === (mails ? "already_handled" : "none"), `${name}: again later, nothing more`, r);
  const over = await call(n, tool, args);
  check(over.isError && /already/i.test(over.message), `${name}: starting over with the same thing is refused`, over);
  // Two conversations, a preview each, confirmed at the same moment. The write is slowed so they overlap.
  const race = async (label, people) => {
    clear(); await outbox();
    const pair = [];
    for (const x of people) pair.push([x, await call(x, tool, args)]);
    sql(`create function slow() returns trigger language plpgsql as 'begin perform pg_sleep(0.4); return new; end'; create trigger a_slow before insert or update on ${table} for each row execute function slow()`);
    const both = await Promise.all(pair.map(([x, y]) => call(x, tool, { ...args, confirm_token: y.confirm_token })));
    sql(`drop trigger a_slow on ${table}; drop function slow()`);
    const once = await left();
    check(both.filter((t) => t.outcome === "done").length === 1 && both.filter((t) => t.error === "refused").length === 1 && once.history.length === 1 && once.mail.length === mails && notices.length === told,
      `${name}: ${label} is done once`, { both, history: once.history, mail: once.mail.length });
  };
  await race("the same thing from two previews at once", [n, n]);
  await race("the same thing from two people's agents at once", [n, other]);
  clear();
  p = await call(n, tool, args);
  sql("update agent_confirmations set expires_at = now() where used_at is null");
  r = await call(n, tool, { ...args, confirm_token: p.confirm_token });
  check(/expired/.test(r.message) && await untouched(), `${name}: an expired confirmation is refused`, r);
  p = await call(n, tool, args);
  sql(`set session_replication_role = replica; update profiles set deactivated_at = now() where id = '${id(1, n)}'`);
  const off = await rpc(agentToken(n), "tools/call", { name: tool, arguments: { ...args, confirm_token: p.confirm_token } });
  sql(`set session_replication_role = replica; update profiles set deactivated_at = null where id = '${id(1, n)}'`);
  const cut = await rpc(agentToken(n, { session_id: id("b", 999) }), "tools/call", { name: tool, arguments: { ...args, confirm_token: p.confirm_token } });
  check(off.status === 401 && cut.status === 401 && await untouched(), `${name}: a deactivated person's or disconnected agent is refused`, [off.status, cut.status]);
}

// ---- Page and agent at the same moment
clear(); await outbox();
p = await call(1, "invite_guest", { email: NEW, property: "p43-one" });
sql(`create function slow() returns trigger language plpgsql as 'begin perform pg_sleep(0.4); return new; end'; create trigger a_slow before insert on invitations for each row execute function slow()`);
const [byAgent, bySite] = await Promise.all([call(1, "invite_guest", { email: NEW, property: "p43-one", confirm_token: p.confirm_token }), viaSite(2, "/admin", "createInvitation", [], invited("member"))]);
sql("drop trigger a_slow on invitations; drop function slow()");
let now = await left();
check((byAgent.outcome === "done") !== (bySite.status === "created") && now.rows[4].length === 1 && now.mail.length === 1, "an agent and a page inviting one person at once: one invitation, one email", [byAgent, bySite]);

// ---- What changed between the preview and the confirmation
clear();
p = await call(1, "invite_guest", { email: "p43-4@test.local", property: "p43-two", booking_id: id(3, 7) });
sql(`set session_replication_role = replica; update bookings set status = 'cancelled' where id = '${id(3, 7)}'`);
r = await call(1, "invite_guest", { email: "p43-4@test.local", property: "p43-two", booking_id: id(3, 7), confirm_token: p.confirm_token });
sql(`set session_replication_role = replica; update bookings set status = 'pending' where id = '${id(3, 7)}'`);
check(r.error === "refused" && (await left()).history.length === 0, "the stay was cancelled since the preview: refused", r);
p = await call(9, "set_property_status", { property: "p43-one", status: "retired" });
sql(`set session_replication_role = replica; insert into bookings (id, property_id, requested_by, start_date, end_date, status, guest_count) values ('${id(3, 90)}', '${P1}', '${id(1, 1)}', current_date + 50, current_date + 51, 'approved', 1)`);
r = await call(9, "set_property_status", { property: "p43-one", status: "retired", confirm_token: p.confirm_token });
sql(`delete from bookings where id = '${id(3, 90)}'`);
check(/changed since the preview/.test(r.message) && (await left()).history.length === 0, "someone booked since the preview: refused, so the new stay is seen", r);

// ---- When email is down, or the first try never got to it
clear(); await outbox(true);
let done = (await viaTool(1, "invite_member", { email: NEW })).done;
check(done.outcome === "done" && done.emails === "not_sent" && /Email Sign-In Link/.test(done.what_to_do) && (await left()).rows[4].length === 1, "email down: the invitation stands, and the agent is told and what to do", done);
await outbox();
clear();
p = await call(1, "invite_guest", { email: NEW, property: "p43-one" });
await direct(agentToken(1), "rpc/agent_change", { method: "POST", body: JSON.stringify({ p_tool: "invite_guest", p_args: { email: NEW, property_id: P1, booking_id: null }, p_confirm_token: p.confirm_token }) });
check((await left()).mail.length === 0, "a change whose answer was lost has emailed no one yet");
r = await call(1, "invite_guest", { email: NEW, property: "p43-one", confirm_token: p.confirm_token });
now = await left();
check(r.already_done && r.emails === "sent" && now.mail.length === 1 && equal(now.mail[0].to, [NEW]) && now.mail[0].html.includes("Property One"), "asked again, it sends the one email, to the right person", [r, now.mail]);
clear();
p = await call(1, "invite_member", { email: NEW });
await direct(agentToken(1), "rpc/agent_change", { method: "POST", body: JSON.stringify({ p_tool: "invite_member", p_args: { email: NEW, role: "member" }, p_confirm_token: p.confirm_token }) });
sql("update invitations set status = 'revoked'");
r = await call(1, "invite_member", { email: NEW, confirm_token: p.confirm_token });
check(r.already_done && r.emails === "already_handled" && (await left()).mail.length === 0, "asked again after it was revoked, it emails no one", r);
clear();
sql(`insert into invitations (email, role, invited_by, token, expires_at) values ('${NEW}', 'member', '${id(1, 2)}', 'old', now() - interval '1 day')`);
r = await call(1, "invite_member", { email: NEW });
check(r.isError && /already a pending invitation/.test(r.message) && /run out/.test(r.message), "an old invitation that ran out: says so, and what to do", r);

// ---- The notice to administrators
sql(`create table kept_people as select id, email, full_name, role, deactivated_at from profiles; create table kept_clients as select * from auth.oauth_clients`);
const people = (q) => sql(`set session_replication_role = replica; ${q}`);
const adminsAre = () => notices.map((m) => m.to.join()).sort();
clear(); await outbox();
people(`update profiles set role = 'admin' where id in ('${id(1, 9)}', '${id(1, 6)}'); update profiles set full_name = 'Mia <b>Member</b>' where id = '${id(1, 1)}';
        update auth.oauth_clients set client_name = E'Nice <img src=x>\\nAgent' where id = '${id("e", 1)}'`);
done = (await viaTool(1, "invite_member", { email: NEW })).done;
now = await left();
let secret = sql("select token from invitations");
check(done.emails === "sent" && done.notice_to_administrators === "sent" && equal(adminsAre(), ["p43-2@test.local", "p43-9@test.local"]) && now.mail.length === 1, "one each, to every administrator whose account is on, and the invitation still goes", { to: adminsAre(), done });
const [notice] = notices;
check([notice.html, notice.text].every((t) => t.includes(NEW) && /revoke the invitation on the Admin page/.test(t) && t.includes("the name it gives itself") && t.includes(`${BASE}/admin`)) && notice.html.includes(">Open Admin</a>"), "it says who, whose agent, the agent's own name and what to do", notice);
check(!/<b>|<img/.test(notice.html) && notice.html.includes("Mia &lt;b&gt;Member&lt;/b&gt;") && notice.html.includes("Nice &lt;img src=x&gt; Agent"), "names in it are shown as text", notice.html);
check([...notice.html.matchAll(/href="([^"]*)"/g)].every((m) => m[1] === `${BASE}/admin`) && !JSON.stringify(notice).includes(secret) && !/login|token=|\u2014/.test(JSON.stringify(notice)), "its one link is the Admin page, and it has no token", notice);
check(!done.text.includes("p43-2@") && !done.text.includes("p43-9@"), "the agent isn't given administrators' addresses", done);
clear();
done = (await viaTool(9, "invite_member", { email: NEW })).done;
await left();
check(done.notice_to_administrators === "sent" && adminsAre().includes("p43-9@test.local"), "an administrator's own agent: they're told too", adminsAre());
// Each email goes whatever happens to the other.
clear();
people("update profiles set role = 'member' where role = 'admin'");
done = (await viaTool(1, "invite_member", { email: NEW })).done;
now = await left();
check(done.outcome === "done" && done.emails === "sent" && done.notice_to_administrators === "not_sent" && now.rows[4].length === 1 && now.mail.length === 1, "no notice sent: the invitation and its email stand", done);
people("update profiles p set full_name = k.full_name, role = k.role, deactivated_at = k.deactivated_at from kept_people k where k.id = p.id; update auth.oauth_clients c set client_name = k.client_name from kept_clients k where k.id = c.id; drop table kept_people, kept_clients");
clear(); await outbox();
await fetch(`${SUPABASE}/__outbox?refuse=${NEW}`);
done = (await viaTool(1, "invite_member", { email: NEW })).done;
now = await left();
check(done.emails === "not_sent" && done.notice_to_administrators === "sent" && notices.length === 1 && now.mail.length === 0, "the invitation email fails: administrators are still told", done);
clear();
await fetch(`${SUPABASE}/__outbox?refuse=p43-2@test.local`);
done = (await viaTool(1, "invite_member", { email: NEW })).done;
now = await left();
check(done.emails === "sent" && done.notice_to_administrators === "not_sent" && notices.length === 0 && now.mail.length === 1 && now.rows[4].length === 1, "the notice fails: the invitation and its email stand", done);
// The first answer was lost, so a repeat sends them: once.
for (const [status, mails, told] of [["pending", 1, 1], ["accepted", 0, 1], ["revoked", 0, 0]]) {
  clear(); await outbox();
  p = await call(1, "invite_member", { email: NEW });
  await direct(agentToken(1), "rpc/agent_change", { method: "POST", body: JSON.stringify({ p_tool: "invite_member", p_args: { email: NEW, role: "member" }, p_confirm_token: p.confirm_token }) });
  sql(`update invitations set status = '${status}'`);
  await Promise.all([0, 1, 2].map(() => call(1, "invite_member", { email: NEW, confirm_token: p.confirm_token })));
  now = await left();
  check(now.mail.length === mails && notices.length === told, `answer lost, invitation ${status} since: ${told ? "administrators are told once" : "no one is emailed"}`, { mail: now.mail.length, notices: notices.length });
}

// ---- Never the invitation's token, nor anyone's address but the one asked about
clear();
const tokens = [];
for (const [n, tool, args] of [[1, "invite_member", { email: NEW }], [2, "invite_guest", { email: "p43-new2@test.local", property: "p43-one" }]]) {
  const x = await viaTool(n, tool, args);
  tokens.push(sql(`select token from invitations where id = '${x.done.invitation_id}'`));
}
check(tokens.every((t) => t.length > 30) && !tokens.some((t) => said.join().includes(t)), "no answer has an invitation's token");
check(sql(`select count(*) from agent_confirmations where result::text ~ '@|Mia|Nora'`) === "0", "what's kept to answer a repeat has no names or addresses");

// ---- Straight to the database: no way round the preview, for a site admin's agent
const before = JSON.stringify((await left()).rows);
for (const [table, key, body] of [["invitations", "id", { email: "p43-zed@test.local", role: "member", token: "z", invited_by: id(1, 2) }], ["property_guests", "profile_id", { property_id: P1, profile_id: id(1, 4), granted_by: id(1, 2) }], ["properties", "id", { status: "inactive", slug: "zed", name: "Zed" }]]) {
  const codes = [];
  for (const [method, path] of [["POST", table], ["PATCH", `${table}?${key}=not.is.null`], ["DELETE", `${table}?${key}=not.is.null`]]) {
    const res = await direct(agentToken(2), path, { method, body: method === "DELETE" ? undefined : JSON.stringify(body) });
    codes.push(res.status === 403 || equal(await res.json(), []));
  }
  check(codes.every(Boolean) && JSON.stringify((await left()).rows) === before, `an agent's token can't add to, change or delete from ${table} directly`, codes);
}
for (const fn of ["change_invitation", "change_property_status", "run_change", "stay_ref"]) {
  const res = await direct(browserToken(2), `rpc/${fn}`, { method: "POST", body: "{}" });
  check(res.status >= 400, `${fn}() can't be called from outside`, res.status);
}

// The page lists the latest fifty calls.
for (const [tool, args] of TOOLS) await call(9, tool, args);
const page = await (await fetch(`${BASE}/account/agents`, { headers: { cookie: cookie(9) } })).text();
const LABELS = ["Invited a family member", "Invited a guest to a property", "Changed a property&#x27;s status"];
check(LABELS.every((l) => page.includes(l)), "Connected Agents says it in plain English", LABELS.filter((l) => !page.includes(l)));
clear();
sql("drop table kept_guests");

console.log(`${count} checks, ${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
