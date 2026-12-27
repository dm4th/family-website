import type { SupabaseClient } from "@supabase/supabase-js";

import { sendEmail } from "@/lib/email/resend";
import {
  bookingApprovedEmail,
  bookingAutoApprovedAdminEmail,
  bookingCancelledEmail,
  bookingDeclinedEmail,
  bookingPendingRequesterEmail,
  bookingRequestedEmail,
  type BookingEmailContext,
} from "@/lib/email/booking-emails";
import { getSiteOrigin } from "@/lib/ics";

/**
 * Transactional booking-notification orchestration.
 *
 * Every function here is BEST-EFFORT: it runs after the booking write has
 * already committed, resolves recipients, and emails them. Failures are logged
 * and swallowed — a notification problem must never roll back or surface an
 * error on the booking action itself. Each returns true if its email went out, or
 * there was no one to send it to, so a caller can say when one didn't.
 *
 * Recipient lookups run under the *acting user's* session (the supabase client
 * passed in), which is sufficient because `profiles` and `property_admins` are
 * both "authenticated read all" — so no service-role key is required, matching
 * this project's no-secret-key constraint.
 *
 * DEPENDENCY — read before tightening RLS: this layer assumes a booking action's
 * session can read every recipient's `profiles.email` and the `property_admins`
 * rows for the property. If a future change restricts member visibility of other
 * members' profiles/emails (e.g. PRD 15 guest access, or per-branch profile
 * scoping), these reads will silently return fewer rows and notifications will
 * quietly stop reaching some recipients. The fix at that point is the
 * `SECURITY DEFINER booking_notification_recipients(p_booking_id)` function
 * PRD 14 specced (same pattern as `ics_bookings_for_token()`), which returns the
 * exact recipient set regardless of the caller's RLS. We deferred it because the
 * session read works today and survives PRD 15 (guests don't book; members keep
 * full profile read) — but it is the designated escape hatch.
 */

// Minimal client shape — we only ever call `.from(...).select(...)`.
type Client = SupabaseClient;

/** The booking facts a notification needs; gathered by the calling action. */
export type BookingNotificationInput = {
  bookingId: string;
  propertyId: string;
  requestedBy: string;
  startDate: string; // ISO
  endDate: string; // ISO (exclusive)
  guestCount: number;
  notes: string | null;
};

/** A property's display name + slug, for headings and calendar links. */
async function loadProperty(
  supabase: Client,
  propertyId: string,
): Promise<{ name: string; slug: string } | null> {
  const { data } = await supabase
    .from("properties")
    .select("name, slug")
    .eq("id", propertyId)
    .single();
  return data ? { name: data.name, slug: data.slug } : null;
}

/** One profile's display name + email. */
async function loadProfile(
  supabase: Client,
  profileId: string,
): Promise<{ name: string; email: string | null } | null> {
  const { data } = await supabase
    .from("profiles")
    .select("full_name, email")
    .eq("id", profileId)
    .single();
  if (!data) return null;
  return { name: data.full_name ?? "A family member", email: data.email };
}

/**
 * Email addresses of everyone who can approve bookings for this property:
 * site admins (`profiles.role = 'admin'`) ∪ the property's own admins
 * (`property_admins`). Deduped, non-empty, with `excludeProfileId` removed so a
 * requester who happens to be an admin doesn't email themselves.
 */
async function loadPropertyAdminEmails(
  supabase: Client,
  propertyId: string,
  excludeProfileId: string,
): Promise<string[]> {
  const [siteAdmins, propAdmins] = await Promise.all([
    supabase.from("profiles").select("id, email").eq("role", "admin"),
    supabase
      .from("property_admins")
      .select("profile_id, profiles(email)")
      .eq("property_id", propertyId),
  ]);

  const byEmail = new Map<string, string>(); // lower-cased email → original

  for (const row of siteAdmins.data ?? []) {
    if (row.id === excludeProfileId) continue;
    const email = (row.email as string | null)?.trim();
    if (email) byEmail.set(email.toLowerCase(), email);
  }

  for (const row of propAdmins.data ?? []) {
    if (row.profile_id === excludeProfileId) continue;
    // The embedded relation may come back as an object or a single-element
    // array depending on PostgREST's inference; handle both.
    const joined = row.profiles as
      | { email: string | null }
      | { email: string | null }[]
      | null;
    const email = (
      Array.isArray(joined) ? joined[0]?.email : joined?.email
    )?.trim();
    if (email) byEmail.set(email.toLowerCase(), email);
  }

  return [...byEmail.values()];
}

/** Build the per-property calendar URL used as the email CTA. */
async function calendarUrl(slug: string): Promise<string> {
  const origin = await getSiteOrigin();
  return `${origin}/properties/${encodeURIComponent(slug)}/calendar`;
}

/** Assemble the shared email context from loaded property + requester data. */
function buildContext(
  property: { name: string; slug: string },
  requesterName: string,
  url: string,
  input: BookingNotificationInput,
): BookingEmailContext {
  return {
    propertyName: property.name,
    requesterName,
    startDate: input.startDate,
    endDate: input.endDate,
    guestCount: input.guestCount,
    notes: input.notes,
    calendarUrl: url,
  };
}

/**
 * New request landed `pending` → alert the property's admins so they can act.
 * (Auto-approved requests skip this and get a confirmation instead — see
 * `notifyBookingApproved`.)
 */
export async function notifyBookingRequested(
  supabase: Client,
  input: BookingNotificationInput,
): Promise<boolean> {
  try {
    const [property, requester] = await Promise.all([
      loadProperty(supabase, input.propertyId),
      loadProfile(supabase, input.requestedBy),
    ]);
    if (!property) return false;
    const admins = await loadPropertyAdminEmails(
      supabase,
      input.propertyId,
      input.requestedBy,
    );
    if (admins.length === 0) return true;

    const ctx = buildContext(
      property,
      requester?.name ?? "A family member",
      await calendarUrl(property.slug),
      input,
    );
    const email = bookingRequestedEmail(ctx);
    const sent = await sendEmail({
      to: admins,
      subject: email.subject,
      html: email.html,
      text: email.text,
      replyTo: requester?.email ?? undefined,
    });
    return sent.ok;
  } catch (err) {
    console.error("[notify] booking-requested failed:", err);
    return false;
  }
}

/**
 * A request landed `pending` → acknowledge the BOOKER ("we've got it, an admin
 * will review"). Pairs with `notifyBookingRequested` (which alerts the admins);
 * together they cover both sides of the pending path. Auto-approved requests
 * skip this and get the confirmation from `notifyBookingApproved` instead, so a
 * booker never receives both for one request.
 */
export async function notifyBookingPendingRequester(
  supabase: Client,
  input: BookingNotificationInput,
): Promise<boolean> {
  try {
    const [property, requester] = await Promise.all([
      loadProperty(supabase, input.propertyId),
      loadProfile(supabase, input.requestedBy),
    ]);
    if (!property || !requester?.email) return false;

    const ctx = buildContext(
      property,
      requester.name,
      await calendarUrl(property.slug),
      input,
    );
    const email = bookingPendingRequesterEmail(ctx);
    const sent = await sendEmail({
      to: [requester.email],
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    return sent.ok;
  } catch (err) {
    console.error("[notify] booking-pending-requester failed:", err);
    return false;
  }
}

/**
 * A request auto-approved → send a CALM FYI to the property's admins + the site
 * admin (the booker gets their own confirmation via `notifyBookingApproved`).
 * The family's explicit ask: "email me and the property admin when a place is
 * booked." `loadPropertyAdminEmails` already returns site-admins ∪ property-
 * admins, so Dan (a site admin) is included.
 */
export async function notifyBookingAutoApprovedAdmins(
  supabase: Client,
  input: BookingNotificationInput,
): Promise<boolean> {
  try {
    const [property, requester] = await Promise.all([
      loadProperty(supabase, input.propertyId),
      loadProfile(supabase, input.requestedBy),
    ]);
    if (!property) return false;
    const admins = await loadPropertyAdminEmails(
      supabase,
      input.propertyId,
      input.requestedBy,
    );
    if (admins.length === 0) return true;

    const ctx = buildContext(
      property,
      requester?.name ?? "A family member",
      await calendarUrl(property.slug),
      input,
    );
    const email = bookingAutoApprovedAdminEmail(ctx);
    const sent = await sendEmail({
      to: admins,
      subject: email.subject,
      html: email.html,
      text: email.text,
      replyTo: requester?.email ?? undefined,
    });
    return sent.ok;
  } catch (err) {
    console.error("[notify] booking-auto-approved-admins failed:", err);
    return false;
  }
}

/** Request confirmed (admin-approved or auto-approved) → tell the requester. */
export async function notifyBookingApproved(
  supabase: Client,
  input: BookingNotificationInput,
  opts: { autoApproved: boolean },
): Promise<boolean> {
  try {
    const [property, requester] = await Promise.all([
      loadProperty(supabase, input.propertyId),
      loadProfile(supabase, input.requestedBy),
    ]);
    if (!property || !requester?.email) return false;

    const ctx = buildContext(
      property,
      requester.name,
      await calendarUrl(property.slug),
      input,
    );
    const email = bookingApprovedEmail(ctx, opts);
    const sent = await sendEmail({
      to: [requester.email],
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    return sent.ok;
  } catch (err) {
    console.error("[notify] booking-approved failed:", err);
    return false;
  }
}

/** Request declined by an admin → tell the requester, with the note if there is one. */
export async function notifyBookingDeclined(
  supabase: Client,
  input: BookingNotificationInput,
  declineNote: string | null,
): Promise<boolean> {
  try {
    const [property, requester] = await Promise.all([
      loadProperty(supabase, input.propertyId),
      loadProfile(supabase, input.requestedBy),
    ]);
    if (!property || !requester?.email) return false;

    const ctx = buildContext(
      property,
      requester.name,
      await calendarUrl(property.slug),
      input,
    );
    const email = bookingDeclinedEmail(ctx, declineNote);
    const sent = await sendEmail({
      to: [requester.email],
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    return sent.ok;
  } catch (err) {
    console.error("[notify] booking-declined failed:", err);
    return false;
  }
}

/**
 * An admin cancelled someone else's booking → tell the requester, with the
 * admin's reason. (Members cancelling their own booking get no email — they
 * took the action themselves.)
 */
export async function notifyBookingCancelled(
  supabase: Client,
  input: BookingNotificationInput,
  cancellationNote: string | null,
): Promise<boolean> {
  try {
    const [property, requester] = await Promise.all([
      loadProperty(supabase, input.propertyId),
      loadProfile(supabase, input.requestedBy),
    ]);
    if (!property || !requester?.email) return false;

    const ctx = buildContext(
      property,
      requester.name,
      await calendarUrl(property.slug),
      input,
    );
    const email = bookingCancelledEmail(ctx, cancellationNote);
    const sent = await sendEmail({
      to: [requester.email],
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    return sent.ok;
  } catch (err) {
    console.error("[notify] booking-cancelled failed:", err);
    return false;
  }
}
