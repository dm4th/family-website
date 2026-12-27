// What the suites share: made-up people's tokens, the site, the database.
import { createPrivateKey, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const { privateJwk } = JSON.parse(fs.readFileSync(new URL("./keys.json", import.meta.url)));
const key = createPrivateKey({ key: privateJwk, format: "jwk" });
export const BASE = process.env.BASE ?? "http://127.0.0.1:3043";
export const SUPABASE = "http://127.0.0.1:54321";
const DB = process.env.PARITY_DB;
export const id = (kind, n) => `43000000-0000-0000-${String(kind).padStart(4, "0")}-${String(n).padStart(12, "0")}`;
export const now = Math.floor(Date.now() / 1000);
export const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const sql = (q) => execFileSync("psql", ["-d", DB, "-Atc", q], { encoding: "utf8" }).trim();

export function jwt(claims) {
  const body = `${b64({ alg: "ES256", typ: "JWT", kid: "k1" })}.${b64({
    role: "authenticated", is_anonymous: false, iss: `${SUPABASE}/auth/v1`, iat: now, exp: now + 3600, aal: "aal1", ...claims,
  })}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
export const agentToken = (n, over = {}) =>
  jwt({
    sub: id(1, n), email: `p43-${n}@test.local`, session_id: id("b", n), client_id: id("e", 1),
    aud: ["authenticated", "mathieson-family-connector"], amr: [{ method: "oauth_provider/authorization_code", timestamp: now }], ...over,
  });
export const browserToken = (n) =>
  jwt({ sub: id(1, n), email: `p43-${n}@test.local`, session_id: id("c", n), aud: "authenticated", amr: [{ method: "otp", timestamp: now }] });

export async function rpc(token, method, params = {}) {
  const res = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text); } catch {}
  return { status: res.status, result: json?.result, text };
}

/** This person's browser cookie, or one made from another token. */
export function cookie(n, token = browserToken(n)) {
  const session = { access_token: token, refresh_token: "r", token_type: "bearer", expires_in: 3600, expires_at: now + 3600, user: { id: id(1, n) } };
  const value = `base64-${b64(session)}`;
  const size = 3180;
  const parts = value.length <= size
    ? [`sb-127-auth-token=${value}`]
    : Array.from({ length: Math.ceil(value.length / size) }, (_, i) => `sb-127-auth-token.${i}=${value.slice(i * size, (i + 1) * size)}`);
  return parts.join("; ");
}
