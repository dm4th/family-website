"use server";

import { createClient } from "@/lib/supabase/server";
import {
  saveBooking,
  type BookingAction,
  type BookingArgs,
} from "@/lib/booking-changes";
import { parseIsoDate } from "@/lib/bookings";

export type BookingActionState =
  | { status: "idle" }
  | { status: "saved"; bookingStatus?: "pending" | "approved" }
  | { status: "error"; message: string };

function readText(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

function readInt(formData: FormData, key: string): number | null {
  const v = readText(formData, key);
  if (!v) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/** The rules, the emails and the page refresh are shared with the agent tools. */
async function change(
  action: BookingAction,
  args: BookingArgs,
): Promise<BookingActionState> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return { status: "error", message: "Not signed in" };
  }
  const result = await saveBooking(supabase, action, args);
  if (!result.ok) return { status: "error", message: result.message };
  return action === "request"
    ? {
        status: "saved",
        bookingStatus: result.status_after as "pending" | "approved",
      }
    : { status: "saved" };
}

export async function createBookingRequest(
  propertyId: string,
  _prev: BookingActionState,
  formData: FormData,
): Promise<BookingActionState> {
  const start = readText(formData, "start_date");
  const end = readText(formData, "end_date");
  if (!start || !end) {
    return { status: "error", message: "Both start and end dates are required." };
  }
  if (!parseIsoDate(start) || !parseIsoDate(end)) {
    return { status: "error", message: "Invalid date format." };
  }
  return change("request", {
    property_id: propertyId,
    start_date: start,
    end_date: end,
    guest_count: readInt(formData, "guest_count") ?? 1,
    notes: readText(formData, "notes"),
  });
}

export async function cancelBooking(
  bookingId: string,
  _prev: BookingActionState,
  formData: FormData,
): Promise<BookingActionState> {
  return change("cancel", {
    booking_id: bookingId,
    note: readText(formData, "cancellation_notes"),
  });
}

export async function approveBooking(
  bookingId: string,
  prev: BookingActionState,
  formData: FormData,
): Promise<BookingActionState> {
  void prev;
  void formData;
  return change("approve", { booking_id: bookingId });
}

export async function declineBooking(
  bookingId: string,
  _prev: BookingActionState,
  formData: FormData,
): Promise<BookingActionState> {
  return change("decline", {
    booking_id: bookingId,
    note: readText(formData, "decline_note"),
  });
}
