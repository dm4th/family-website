import type { SupabaseClient } from "@supabase/supabase-js";

import { sendEmail } from "@/lib/email/resend";
import {
  feedbackSubmittedEmail,
  type FeedbackEmailContext,
} from "@/lib/email/feedback-email";
import { getSiteOrigin } from "@/lib/ics";
import type { FeedbackCategory } from "@/lib/db/schema";

/**
 * Best-effort feedback notification. Mirrors the booking notifier's posture
 * (see src/lib/notifications/bookings.ts): runs AFTER the feedback row has
 * committed, resolves admin recipients under the acting user's session, and
 * swallows any failure — a notification problem must never surface an error on
 * the submission itself.
 *
 * Recipients are the site admins (`profiles.role = 'admin'`). `profiles` is
 * "authenticated read all", so this works for a member submitter. GUEST
 * submitters, however, have restricted profile visibility (PRD 15) and may read
 * zero admin emails — in which case this quietly sends nothing. That's the
 * accepted trade-off for now: the row is always the durable record (the admin
 * queue shows it regardless), and the email is a convenience layer. The
 * designated escape hatch, if guest submissions must always email, is a
 * `SECURITY DEFINER admin_notification_emails()` function (same pattern the
 * booking notifier documents).
 *
 * Extra recipients: `FEEDBACK_EXTRA_RECIPIENTS` (server-only, comma-separated)
 * adds fixed addresses, e.g. Claude's intake inbox, which triages problem
 * reports into `bugs/`. These come from env rather than `profiles`, so guest
 * submissions reach them too. Reply-To is the submitter's session email (see
 * `submitterEmail`), so any recipient can answer them directly.
 */

type Client = SupabaseClient;

export type FeedbackNotificationInput = {
  category: FeedbackCategory;
  message: string;
  pageUrl: string | null;
  submittedBy: string;
  /**
   * The address on the submitter's verified sign-in, NOT `profiles.email`.
   * Users can edit their own profile row (only `role`/`deactivated_at` are
   * guarded), so a profile email could be set to another family member's
   * address, and the intake inbox trusts Reply-To as the reporter's identity.
   */
  submitterEmail: string | null;
};

/**
 * Site-admin email addresses, deduped and non-empty. `exclude` leaves one
 * person out; `activeOnly` leaves out accounts that are turned off.
 */
export async function loadAdminEmails(
  supabase: Client,
  { exclude, activeOnly = false }: { exclude?: string; activeOnly?: boolean } = {},
): Promise<string[]> {
  let admins = supabase.from("profiles").select("id, email").eq("role", "admin");
  if (activeOnly) admins = admins.is("deactivated_at", null);
  const { data, error } = await admins;
  if (error) console.error("[notify] could not read administrators", error.message);

  const byEmail = new Map<string, string>(); // lower-cased → original
  for (const row of data ?? []) {
    if (row.id === exclude) continue;
    const email = (row.email as string | null)?.trim();
    if (email) byEmail.set(email.toLowerCase(), email);
  }
  return [...byEmail.values()];
}

/** Fixed extra recipients from `FEEDBACK_EXTRA_RECIPIENTS` (comma-separated). */
export function extraFeedbackRecipients(
  raw: string | undefined = process.env.FEEDBACK_EXTRA_RECIPIENTS,
): string[] {
  return (raw ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter((address) => address.includes("@"));
}

/** Merge address lists, deduped case-insensitively, keeping first spelling. */
function mergeRecipients(...lists: string[][]): string[] {
  const byEmail = new Map<string, string>();
  for (const address of lists.flat()) {
    const key = address.toLowerCase();
    if (!byEmail.has(key)) byEmail.set(key, address);
  }
  return [...byEmail.values()];
}

/** The submitter's display name, with a generic fallback. */
async function loadSubmitterName(
  supabase: Client,
  profileId: string,
): Promise<string> {
  const { data } = await supabase
    .from("profiles")
    .select("full_name")
    .eq("id", profileId)
    .maybeSingle();
  return (data?.full_name as string | null)?.trim() || "A family member";
}

/**
 * New feedback landed → alert the admins so nothing is lost. True if every
 * email went out, or there was no one to email.
 */
export async function notifyFeedbackSubmitted(
  supabase: Client,
  input: FeedbackNotificationInput,
): Promise<boolean> {
  try {
    const [admins, submitterName] = await Promise.all([
      loadAdminEmails(supabase, { exclude: input.submittedBy }),
      loadSubmitterName(supabase, input.submittedBy),
    ]);
    // Admins share one message; each extra recipient gets its own copy, so an
    // outside inbox (e.g. Claude's intake) never sees the admins' addresses.
    const adminKeys = new Set(admins.map((a) => a.toLowerCase()));
    const extras = mergeRecipients(extraFeedbackRecipients()).filter(
      (address) => !adminKeys.has(address.toLowerCase()),
    );
    if (admins.length === 0 && extras.length === 0) return true;

    const origin = await getSiteOrigin();
    const ctx: FeedbackEmailContext = {
      category: input.category,
      message: input.message,
      pageUrl: input.pageUrl,
      submitterName,
      triageUrl: `${origin}/admin/feedback`,
    };
    const email = feedbackSubmittedEmail(ctx);
    const send = (to: string[]) =>
      sendEmail({
        to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        replyTo: input.submitterEmail?.trim() || undefined,
      });
    const sent = await Promise.all([
      ...(admins.length > 0 ? [send(admins)] : []),
      ...extras.map((address) => send([address])),
    ]);
    return sent.every((s) => s.ok);
  } catch (err) {
    console.error("[notify] feedback-submitted failed:", err);
    return false;
  }
}
