"use server";

import { revalidatePath } from "next/cache";

import { createClient } from "@/lib/supabase/server";

const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Disconnect one agent (PRD 43). Supabase Auth marks the member's consent
 * revoked and deletes every session it issued to that client, so its refresh
 * token dies at once. Its current access token stops working too, everywhere:
 * is_active(), which every table and storage bucket requires, checks that an
 * agent's session still exists (20261225000001).
 *
 * Runs as the member's own browser session; it can only revoke their grants.
 */
export async function disconnectAgent(
  clientId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!CLIENT_ID.test(clientId)) {
    return { ok: false, message: "That agent wasn't recognized." };
  }
  const supabase = await createClient();
  const { error } = await supabase.auth.oauth.revokeGrant({ clientId });
  if (error) {
    console.error("[agents] revokeGrant failed", error.status, error.message);
    return { ok: false, message: "We couldn't disconnect it. Please try again." };
  }
  revalidatePath("/account/agents");
  return { ok: true };
}
