// Bearer-token verification for the agent connector (PRD 43).
//
// The agent's access token is an ordinary Supabase user JWT minted by Auth's
// OAuth 2.1 server. It is accepted here only when ALL of these hold:
//   * the signature and expiry verify (Supabase JWKS, via auth.getClaims);
//   * the issuer is this project's Auth;
//   * it was issued to an OAuth client (`client_id`) and carries the
//     connector audience the access-token hook adds, so a member's ordinary
//     browser token can't be replayed here;
//   * it is a signed-in, non-anonymous user;
//   * its session still exists for that client and the member is active
//     (agent_token_live()), so Disconnect and deactivation bite on the very
//     next call rather than when the token expires.
// Anything else returns undefined, which withMcpAuth turns into a 401.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthInfo } from "@modelcontextprotocol/server";

import { getSupabasePublicKey, getSupabaseUrl } from "@/lib/supabase/env";
import { CONNECTOR_AUDIENCE, authIssuer } from "./constants";

/** What a verified token tells the tools. Stored on AuthInfo.extra. */
export type AgentIdentity = {
  userId: string;
  clientId: string;
  sessionId: string;
  /** The address on their sign-in, as Supabase Auth signed it. */
  email: string | null;
};

// One verifier client per server instance, so the JWKS it fetches is cached
// across requests. It never holds a session.
let verifier: SupabaseClient | null = null;
function verifierClient(): SupabaseClient {
  verifier ??= createClient(getSupabaseUrl(), getSupabasePublicKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return verifier;
}

/**
 * A Supabase client that acts as the agent's user: every query carries the
 * agent's own JWT, so RLS applies exactly as it does in that user's browser.
 * No service-role key, ever.
 */
export function supabaseForToken(token: string): SupabaseClient {
  return createClient(getSupabaseUrl(), getSupabasePublicKey(), {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function audienceList(aud: unknown): string[] {
  if (typeof aud === "string") return [aud];
  if (Array.isArray(aud)) return aud.filter((a): a is string => typeof a === "string");
  return [];
}

/**
 * The pure claim checks, separated so they can be tested without a network.
 * Returns the identity, or null with nothing else said (the 401 is generic on
 * purpose: a caller learns nothing about why their token failed).
 */
export function checkAgentClaims(
  claims: Record<string, unknown>,
  issuer: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): AgentIdentity | null {
  const sub = claims.sub;
  const clientId = claims.client_id;
  const sessionId = claims.session_id;
  if (typeof sub !== "string" || !sub) return null;
  if (typeof clientId !== "string" || !clientId) return null;
  if (typeof sessionId !== "string" || !sessionId) return null;
  if (claims.iss !== issuer) return null;
  if (claims.role !== "authenticated") return null;
  if (claims.is_anonymous === true) return null;
  if (!audienceList(claims.aud).includes(CONNECTOR_AUDIENCE)) return null;
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
  const email = typeof claims.email === "string" ? claims.email : null;
  return { userId: sub, clientId, sessionId, email };
}

/** The verifyToken callback for withMcpAuth. */
export async function verifyAgentToken(
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;

  let claims: Record<string, unknown>;
  try {
    const { data, error } = await verifierClient().auth.getClaims(bearerToken);
    if (error || !data) return undefined;
    claims = data.claims as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const identity = checkAgentClaims(claims, authIssuer(getSupabaseUrl()));
  if (!identity) return undefined;

  // Live-session and active-member check, asked as the agent's own user.
  const { data: live, error } = await supabaseForToken(bearerToken).rpc(
    "agent_token_live",
  );
  if (error || live !== true) return undefined;

  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token: bearerToken,
    clientId: identity.clientId,
    scopes: scope.split(" ").filter(Boolean),
    expiresAt: claims.exp as number,
    extra: { identity },
  };
}

/** Read back the identity verifyAgentToken stored. */
export function identityFrom(authInfo: AuthInfo | undefined): AgentIdentity | null {
  const identity = (authInfo?.extra as { identity?: AgentIdentity } | undefined)
    ?.identity;
  return identity ?? null;
}
