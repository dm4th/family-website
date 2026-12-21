// OAuth 2.0 Protected Resource Metadata (RFC 9728) for the agent connector
// (PRD 43). An agent that gets a 401 from /api/mcp reads this to learn that
// Supabase Auth is the authorization server to sign in with.
//
// Served at both /.well-known/oauth-protected-resource and the path-suffixed
// /.well-known/oauth-protected-resource/api/mcp; both describe the one
// resource, /api/mcp. Public, like every .well-known document.

import {
  generateProtectedResourceMetadata,
  getPublicOrigin,
  metadataCorsOptionsRequestHandler,
} from "mcp-handler";

import { getSupabaseUrl } from "@/lib/supabase/env";
import { MCP_PATH, authIssuer } from "@/lib/mcp/constants";

export const dynamic = "force-dynamic";

type RouteParams = Promise<{ path?: string[] }>;

export async function GET(
  req: Request,
  { params }: { params: RouteParams },
): Promise<Response> {
  // Only the bare path and the one resource we serve.
  const { path = [] } = await params;
  if (path.length > 0 && `/${path.join("/")}` !== MCP_PATH) {
    return new Response("Not found", { status: 404 });
  }

  const metadata = generateProtectedResourceMetadata({
    authServerUrls: [authIssuer(getSupabaseUrl())],
    resourceUrl: `${getPublicOrigin(req)}${MCP_PATH}`,
    additionalMetadata: { resource_name: "Mathieson Family" },
  });
  return new Response(JSON.stringify(metadata), {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Cache-Control": "max-age=3600",
      "Content-Type": "application/json",
    },
  });
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
