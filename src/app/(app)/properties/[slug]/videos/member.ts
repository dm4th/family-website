import "server-only";

import { resolveViewer } from "@/lib/guest";
import { createClient } from "@/lib/supabase/server";

/**
 * Active, non-guest member. RLS's restrictive is_active() policy already stops
 * a deactivated account writing rows, but minting a YouTube upload session
 * touches no table, so it has to be checked here explicitly.
 */
export async function requireMember(): Promise<
  | { ok: true; userId: string; supabase: Awaited<ReturnType<typeof createClient>> }
  | { ok: false; message: string }
> {
  const viewer = await resolveViewer();
  if (!viewer) return { ok: false, message: "Please sign in again." };
  if (viewer.isGuest) {
    return { ok: false, message: "Guests can't add or change videos." };
  }
  const supabase = await createClient();
  const { data: active } = await supabase.rpc("is_active");
  if (active !== true) {
    return { ok: false, message: "This account isn't active." };
  }
  return { ok: true, userId: viewer.userId, supabase };
}
