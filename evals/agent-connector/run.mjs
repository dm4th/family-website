import { createPrivateKey, sign } from "node:crypto";
import fs from "node:fs";

const { privateJwk } = JSON.parse(fs.readFileSync(new URL("./keys.json", import.meta.url)));
const key = createPrivateKey({ key: privateJwk, format: "jwk" });
const BASE = "http://127.0.0.1:3043";
const ISS = "http://127.0.0.1:54321/auth/v1";
const now = Math.floor(Date.now() / 1000);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(over = {}, { kid = "k1", badSig = false } = {}) {
  const h = b64({ alg: "ES256", typ: "JWT", kid });
  const p = b64({
    sub: "aaaaaaaa-0000-0000-0000-000000000001", role: "authenticated", is_anonymous: false,
    aud: ["authenticated", "mathieson-family-connector"], iss: ISS, iat: now, exp: now + 3600,
    session_id: "5e550000-0000-0000-0000-0000000000a1", client_id: "cccccccc-0000-0000-0000-000000000001",
    aal: "aal1", amr: [{ method: "oauth_provider/authorization_code", timestamp: now }], ...over,
  });
  let s = sign("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  if (badSig) s = s.slice(0, -4) + (s.endsWith("AAAA") ? "BBBB" : "AAAA");
  return `${h}.${p}.${s}`;
}
async function rpc(token, method, params = {}, id = 1) {
  const res = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18", ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  let json = null;
  const m = text.match(/^data: (.*)$/m);
  try { json = JSON.parse(m ? m[1] : text); } catch {}
  return { status: res.status, www: res.headers.get("www-authenticate"), json, text };
}
let fail = 0;
const check = (ok, name, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  " + extra}`); if (!ok) fail++; };

const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } };

// Unauthenticated / bad tokens -> 401 with the metadata pointer.
const none = await rpc(null, "initialize", init);
check(none.status === 401 && /resource_metadata="http:\/\/127\.0\.0\.1:3043\/\.well-known\/oauth-protected-resource\/api\/mcp"/.test(none.www ?? ""), "no token: 401 + resource_metadata", `${none.status} ${none.www}`);
const cases = {
  "browser token (no client_id, aud authenticated)": jwt({ client_id: undefined, aud: "authenticated" }),
  "OAuth token without connector audience (hook off)": jwt({ aud: "authenticated" }),
  "wrong issuer": jwt({ iss: "https://evil.example/auth/v1" }),
  "expired": jwt({ exp: now - 10, iat: now - 3700 }),
  "bad signature": jwt({}, { badSig: true }),
  "anonymous user": jwt({ is_anonymous: true }),
  "role anon": jwt({ role: "anon" }),
  "disconnected session (agent_token_live false)": jwt({ session_id: "5e550000-0000-0000-0000-0000000000ff" }),
  "garbage": "not.a.jwt",
};
for (const [name, tok] of Object.entries(cases)) {
  const r = await rpc(tok, "initialize", init);
  check(r.status === 401, `${name}: 401`, `${r.status} ${r.text.slice(0, 120)}`);
}

// Valid agent token.
const good = jwt();
const i = await rpc(good, "initialize", init);
check(i.status === 200 && i.json?.result?.serverInfo?.name === "mathieson-family", "valid: initialize", `${i.status} ${i.text.slice(0, 200)}`);
const l = await rpc(good, "tools/list", {}, 2);
const names = l.json?.result?.tools?.map((t) => t.name);
check(JSON.stringify([...(names ?? [])].sort()) === JSON.stringify([
  "add_property_contact", "add_property_how_to", "add_property_video", "add_reminder", "approve_booking", "attach_photos", "cancel_my_booking", "decline_booking", "get_availability", "get_calendar", "get_person", "get_property", "get_video_transcript", "invite_guest", "invite_member", "list_pending_requests", "list_properties", "request_booking", "request_photo_upload",
  "search_directory", "search_family_history", "search_how_to", "set_property_status", "submit_feedback", "update_property_contact", "update_property_how_to", "whoami",
]), "valid: tools/list is exactly the member's twenty-seven tools", l.text.slice(0, 300));
const w = l.json?.result?.tools?.find((t) => t.name === "whoami");
check(w?.annotations?.readOnlyHint === true && w?.annotations?.openWorldHint === false, "valid: whoami annotated read-only, closed-world", JSON.stringify(w?.annotations));
const c = await rpc(good, "tools/call", { name: "whoami", arguments: {} }, 3);
const sc = c.json?.result?.structuredContent;
check(sc?.member?.name === "Test Member" && sc?.member?.role === "member" && sc?.connection?.client_id === "cccccccc-0000-0000-0000-000000000001" && !c.json?.result?.isError, "valid: whoami returns the member as structured data", c.text.slice(0, 400));
const audit = await (await fetch("http://127.0.0.1:54321/__audit")).json();
const row = audit.at(-1)?.body;
check(audit.length === 1 && row.tool === "whoami" && row.status === "ok" && row.client_id === "cccccccc-0000-0000-0000-000000000001" && /^[0-9a-f]{64}$/.test(row.args_hash) && !("profile_id" in row), "audit: one row, own client, hashed args, profile from token", JSON.stringify(audit));

// Role lookup fails: refused with 503, no tools shown, nothing audited.
const before = (await (await fetch("http://127.0.0.1:54321/__audit")).json()).length;
const roleErr = await rpc(jwt({ sub: "aaaaaaaa-0000-0000-0000-000000000009", session_id: "5e550000-0000-0000-0000-0000000000a9" }), "tools/list", {}, 4);
const after = (await (await fetch("http://127.0.0.1:54321/__audit")).json()).length;
check(roleErr.status === 503 && !roleErr.json?.result && before === after, "role lookup error: 503, no tool list", `${roleErr.status} ${roleErr.text.slice(0, 160)}`);

// Metadata documents.
for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/mcp"]) {
  const r = await fetch(BASE + p);
  const j = await r.json().catch(() => null);
  check(r.status === 200 && j?.resource === `${BASE}/api/mcp` && j?.authorization_servers?.[0] === ISS, `metadata ${p}`, JSON.stringify(j));
}
const bad = await fetch(BASE + "/.well-known/oauth-protected-resource/other");
check(bad.status === 404, "metadata: unknown resource path 404s", String(bad.status));

// The consent page still needs a session (redirect to /login, return cookie set).
const cons = await fetch(BASE + "/oauth/consent?authorization_id=abc123", { redirect: "manual" });
const sc2 = cons.headers.get("set-cookie") ?? "";
check(cons.status === 307 && /\/login/.test(cons.headers.get("location")) && /fam_consent_return=%2Foauth%2Fconsent%3Fauthorization_id%3Dabc123/.test(sc2) && /HttpOnly/i.test(sc2), "consent: signed-out -> /login with return cookie", `${cons.status} ${cons.headers.get("location")} ${sc2}`);
const evil = await fetch(BASE + "/oauth/consent?authorization_id=abc&next=https://evil.example", { redirect: "manual" });
check(!/fam_consent_return/.test(evil.headers.get("set-cookie") ?? ""), "consent: unexpected params never stored");
const other = await fetch(BASE + "/admin", { redirect: "manual" });
check(other.status === 307 && !/fam_consent_return/.test(other.headers.get("set-cookie") ?? ""), "other pages: no return cookie");

console.log(fail ? `${fail} FAILED` : "ALL PASSED");
process.exit(fail ? 1 : 0);
