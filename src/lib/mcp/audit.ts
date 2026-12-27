// Agent tool-call audit (PRD 43). Every MCP tool call writes one row to
// agent_tool_calls through the agent's OWN client: RLS only lets an agent
// token insert a row for its own user and its own client_id. A tool that
// changes something is logged by the database function that makes the change;
// only its failures and early refusals are written from here.

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export type CallStatus = "ok" | "error" | "refused";

/** Stable JSON: object keys sorted at every level, so equal args hash equal. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** SHA-256 of the canonical arguments. The arguments themselves are never stored. */
export function hashArgs(args: unknown): string {
  return createHash("sha256").update(canonicalJson(args ?? {})).digest("hex");
}

/**
 * Write the audit row. Returns false if it couldn't be written; callers fail
 * the tool call in that case, so nothing an agent does goes unrecorded.
 */
export async function recordToolCall(
  supabase: SupabaseClient,
  row: { clientId: string; tool: string; args: unknown; status: CallStatus },
): Promise<boolean> {
  const { error } = await supabase.from("agent_tool_calls").insert({
    client_id: row.clientId,
    tool: row.tool,
    args_hash: hashArgs(row.args),
    status: row.status,
  });
  if (error) {
    console.error("[mcp] audit insert failed", error.code, error.message);
    return false;
  }
  return true;
}
