"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { createClient } from "@/lib/supabase/server";
import { CONSENT_RETURN_COOKIE } from "@/lib/auth/consent-return";

const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The member's answer on the consent page (PRD 43). Supabase Auth records the
 * decision against the member's own session and hands back where to send the
 * browser: the agent's redirect, carrying a code on Allow or `access_denied`
 * on Don't Allow.
 */
export async function decideConsent(formData: FormData): Promise<void> {
  const authorizationId = String(formData.get("authorization_id") ?? "");
  const allow = formData.get("decision") === "allow";
  if (!AUTHORIZATION_ID.test(authorizationId)) {
    redirect("/oauth/consent");
  }

  // The return trip after sign-in is done either way.
  (await cookies()).delete(CONSENT_RETURN_COOKIE);

  const supabase = await createClient();
  const options = { skipBrowserRedirect: true };
  const { data, error } = allow
    ? await supabase.auth.oauth.approveAuthorization(authorizationId, options)
    : await supabase.auth.oauth.denyAuthorization(authorizationId, options);

  if (error || !data?.redirect_url) {
    redirect(
      `/oauth/consent?authorization_id=${encodeURIComponent(authorizationId)}&failed=1`,
    );
  }
  redirect(data.redirect_url);
}
