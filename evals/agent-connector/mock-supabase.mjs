// Mock of the Supabase endpoints /api/mcp touches. Writes its key to ./keys.json.
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" };
fs.writeFileSync(new URL("./keys.json", import.meta.url), JSON.stringify({ privateJwk: privateKey.export({ format: "jwk" }) }));
const LIVE = new Set(["5e550000-0000-0000-0000-0000000000a1", "5e550000-0000-0000-0000-0000000000a9"]);
// A member whose role lookup errors: /api/mcp must refuse, not guess.
const ROLE_ERROR_SUB = "aaaaaaaa-0000-0000-0000-000000000009";
const audit = [];

function claimsOf(req) {
  const t = (req.headers.authorization || "").split(" ")[1] || "";
  try { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()); } catch { return {}; }
}
http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (u.pathname === "/auth/v1/.well-known/jwks.json") return send(200, { keys: [jwk] });
    if (u.pathname === "/rest/v1/rpc/agent_token_live") return send(200, LIVE.has(claimsOf(req).session_id) && !!claimsOf(req).client_id);
    if (u.pathname === "/rest/v1/rpc/is_admin") return claimsOf(req).sub === ROLE_ERROR_SUB ? send(500, { message: "boom" }) : send(200, false);
    if (u.pathname === "/rest/v1/rpc/is_guest") return send(200, false);
    if (u.pathname === "/rest/v1/profiles") return send(200, [{ id: claimsOf(req).sub, full_name: "Test Member", email: "a@example.test" }]);
    if (u.pathname === "/rest/v1/agent_tool_calls" && req.method === "POST") { audit.push({ body: JSON.parse(body), sub: claimsOf(req).sub }); res.writeHead(201); return res.end(); }
    if (u.pathname === "/__audit") return send(200, audit);
    send(404, { path: u.pathname });
  });
}).listen(54321, () => console.log("mock up"));
