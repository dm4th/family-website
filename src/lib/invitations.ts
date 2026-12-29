// Invitation emails, from the site and from a member's agent (PRD 39, PRD 43
// s3). Who may invite whom, and to what, is the database's change_invitation().

import type { SupabaseClient } from "@supabase/supabase-js";

import { invitationEmail } from "@/lib/email/invitation-email";
import { sendEmail } from "@/lib/email/resend";
import { agentInviteAdminNotice } from "@/lib/email/security-email";
import { displayName } from "@/lib/display-name";
import { agentDisplayName } from "@/lib/mcp/client-name";
import { loadAdminEmails } from "@/lib/notifications/feedback";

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

/**
 * Tell every active administrator that someone's agent invited a member, the
 * inviter included if they are one. Returns whether every notice went out, and
 * never throws: the invitation stands either way.
 */
export async function notifyAdminsOfAgentInvite({
  supabase,
  inviterId,
  invitationId,
  invitedEmail,
  origin,
}: {
  supabase: SupabaseClient;
  inviterId: string;
  invitationId: string;
  invitedEmail: string;
  origin: string;
}): Promise<boolean> {
  try {
    const [admins, inviter, history] = await Promise.all([
      loadAdminEmails(supabase, { activeOnly: true }),
      supabase.from("profiles").select("full_name, email").eq("id", inviterId).maybeSingle(),
      // The database wrote the agent's name beside the invitation's history.
      supabase
        .from("revisions")
        .select("via_agent")
        .eq("entity_type", "invitation")
        .eq("entity_id", invitationId)
        .limit(1)
        .maybeSingle(),
    ]);
    if (admins.length === 0) {
      console.error("[invite] no administrator to tell about an agent's invitation");
      return false;
    }
    const notice = agentInviteAdminNotice({
      invitedEmail,
      inviterName: displayName(inviter.data?.full_name, inviter.data?.email),
      agentName: agentDisplayName(history.data?.via_agent, "an agent"),
      adminUrl: `${origin}/admin`,
    });
    // One message each, so no administrator's address is shown to another.
    let sent = 0;
    for (const to of admins) {
      if ((await sendEmail({ to: [to], ...notice })).ok) sent++;
    }
    if (sent < admins.length) {
      console.error(
        `[invite] agent invitation notice: ${sent} of ${admins.length} administrators told`,
      );
    }
    return sent === admins.length;
  } catch (err) {
    console.error("[invite] agent invitation notice failed", err);
    return false;
  }
}
