import "server-only";

import { createClient } from "@/lib/supabase/server";

/** The state cookie that ties Google's redirect back to the admin who started it. */
export const STATE_COOKIE = "yt_connect_state";

/**
 * One fixed redirect URI, registered once in the Google Cloud OAuth client:
 *   https://www.mathiesonfamily.app/admin/youtube/callback
 */
export function connectRedirectUri(): string {
  const site = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "");
  if (!site) throw new Error("NEXT_PUBLIC_SITE_URL isn't set.");
  return `${site}/admin/youtube/callback`;
}

/** Site admins only (PRD 41: the connect-channel route is site-admin only). */
export async function isSiteAdmin(): Promise<boolean> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return false;
  const { data } = await supabase.rpc("is_admin");
  return data === true;
}
