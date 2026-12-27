// Invitation emails, from the site and from a member's agent (PRD 39, PRD 43
// s3). Who may invite whom, and to what, is the database's change_invitation().

import type { SupabaseClient } from "@supabase/supabase-js";

import { invitationEmail } from "@/lib/email/invitation-email";
import { sendEmail } from "@/lib/email/resend";

/**
 * Send the warm invitation email. Best-effort by design: returns whether it
 * went out so the inviter can be told the truth, and never throws.
 *
 * The CTA lands on /login with the address prefilled rather than carrying a
 * magic link of its own. Two reasons: an emailed link would be a second,
 * competing sign-in email next to the existing "Email Sign-In Link" button, and
 * links in forwarded email age badly. Prefilling gets the same result (the one
 * address that works, already typed) without either problem.
 */
export async function sendInvitationEmail({
  supabase,
  inviterId,
  invitedEmail,
  isGuest,
  grantPropertyId,
  origin,
}: {
  supabase: SupabaseClient;
  inviterId: string;
  invitedEmail: string;
  isGuest: boolean;
  grantPropertyId: string | null;
  origin: string;
}): Promise<boolean> {
  try {
    const { data: inviter } = await supabase
      .from("profiles")
      .select("full_name")
      .eq("id", inviterId)
      .single();

    let propertyName: string | null = null;
    if (isGuest && grantPropertyId) {
      const { data: property } = await supabase
        .from("properties")
        .select("name")
        .eq("id", grantPropertyId)
        .single();
      propertyName = (property?.name as string | null) ?? null;
    }

    const rendered = invitationEmail({
      invitedEmail,
      inviterName: (inviter?.full_name as string | null)?.trim() || "",
      acceptUrl: `${origin}/login?email=${encodeURIComponent(invitedEmail)}`,
      isGuest,
      propertyName,
    });

    const result = await sendEmail({
      to: [invitedEmail],
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    return result.ok;
  } catch (err) {
    console.error(
      `[invite] could not send invitation email: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}
