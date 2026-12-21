// Agent connector constants (PRD 43).

/**
 * The audience the Custom Access Token Hook adds to every token Supabase Auth
 * issues to an OAuth client (supabase/migrations/20261213000001_agent_connector.sql).
 * /api/mcp refuses any token without it. Keep the two in step.
 */
export const CONNECTOR_AUDIENCE = "mathieson-family-connector";

/** Where the MCP endpoint lives, relative to the site origin. */
export const MCP_PATH = "/api/mcp";

/** Supabase Auth's issuer, which is also the OAuth authorization server. */
export function authIssuer(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/auth/v1`;
}
