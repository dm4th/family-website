// Booking changes, from the site and from a member's agent (PRD 43 s2a).
//
// The rules live in one place, the database's change_booking(): who may do
// what, conflicts, peak dates, closed homes, the booking row and its history
// entry. A page calls it through save_booking(); an agent through
// agent_booking(), which adds the preview and confirmation. What follows a
// change (emails, refreshed pages) is here, once, for both.

import { revalidatePath } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";

import type { BookingStatus } from "@/lib/db/schema";
import {
  notifyBookingApproved,
  notifyBookingAutoApprovedAdmins,
  notifyBookingCancelled,
  notifyBookingDeclined,
  notifyBookingPendingRequester,
  notifyBookingRequested,
} from "@/lib/notifications/bookings";

export type BookingAction = "request" | "cancel" | "approve" | "decline";

/** What change_booking() takes: a new stay, or a booking and a note. */
export type BookingArgs =
  | {
      property_id: string;
      start_date: string;
      /** Checkout day, not a night of the stay. */
      end_date: string;
      guest_count: number;
      notes: string | null;
    }
  | { booking_id: string; note?: string | null };

/** What change_booking() answers when the change is allowed. */
export type BookingChange = {
  action: BookingAction;
  /** Null in the preview of a new request. */
  booking_id: string | null;
  property: { id: string; slug: string; name: string; status: string };
  start_date: string;
  end_date: string;
  guest_count: number;
  requested_by: string;
  /** Is it the caller's own stay? */
  own: boolean;
  /** What the person who asked for the stay is called and wrote. */
  asked: { name: string | null; notes: string | null };
  status_before: BookingStatus | null;
  status_after: BookingStatus;
  /** Why a new request waits for an admin. Empty if it doesn't. */
  waits_for: ("maintenance" | "peak_dates" | "overlapping_request")[];
  overlapping_requests: number;
  note: string | null;
};

type SaveResult = ({ ok: true } & BookingChange) | { ok: false; message: string };

/** Make a change as the signed-in browser user, with everything that follows. */
export async function saveBooking(
  supabase: SupabaseClient,
  action: BookingAction,
  args: BookingArgs,
): Promise<SaveResult> {
  const { data, error } = await supabase.rpc("save_booking", {
    p_action: action,
    p_args: args,
  });
  if (error) {
    console.error("[bookings] save_booking failed", error.code, error.message);
    return { ok: false, message: "Could not save the booking." };
  }
  const result = data as SaveResult;
  if (result.ok) {
    await sendBookingEmails(supabase, result);
    refreshBookingPages(result.property.slug);
  }
  return result;
}

/**
 * The emails a change sends. Best-effort: the change stands either way. True if
 * every one went out, or there was no one to email.
 */
export async function sendBookingEmails(
  supabase: SupabaseClient,
  change: BookingChange,
): Promise<boolean> {
  if (!change.booking_id) return true;
  const input = {
    bookingId: change.booking_id,
    propertyId: change.property.id,
    requestedBy: change.requested_by,
    startDate: change.start_date,
    endDate: change.end_date,
    guestCount: change.guest_count,
    notes: change.asked.notes,
  };
  switch (change.action) {
    case "request": {
      // Approved: confirm to the booker, and a calm FYI to the admins.
      // Pending: ask the admins to act, and tell the booker it's in.
      const sent =
        change.status_after === "approved"
          ? [
              await notifyBookingApproved(supabase, input, { autoApproved: true }),
              await notifyBookingAutoApprovedAdmins(supabase, input),
            ]
          : [
              await notifyBookingRequested(supabase, input),
              await notifyBookingPendingRequester(supabase, input),
            ];
      return sent.every(Boolean);
    }
    case "cancel":
      // Someone cancelling their own stay already knows.
      return change.own || notifyBookingCancelled(supabase, input, change.note);
    case "approve":
      return notifyBookingApproved(supabase, input, { autoApproved: false });
    case "decline":
      return notifyBookingDeclined(supabase, input, change.note);
  }
}

/** The pages that show bookings. */
export function refreshBookingPages(slug: string): void {
  revalidatePath(`/properties/${slug}/calendar`);
  revalidatePath("/calendar");
  revalidatePath("/admin");
}
