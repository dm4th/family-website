// The calendar pages' reads (PRDs 06, 15, 32), shared with the agent connector
// (PRD 43). Each takes the caller's own client, so RLS answers for whoever is
// asking.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { ReminderRecurrence } from "@/lib/db/schema";
import { expandOccurrences } from "@/lib/reminders";

export type CalendarWindow = {
  /** YYYY-MM-DD, inclusive. */
  start: string;
  /** YYYY-MM-DD, inclusive. */
  end: string;
};

/** What the calendars cover: from six months back to six months ahead. */
export function calendarWindow(now: Date = new Date()): CalendarWindow {
  const start = new Date(now.getFullYear(), now.getMonth() - 6, 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 7, 0);
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

export type CalendarBookingRow = {
  id: string;
  property_id: string;
  start_date: string;
  end_date: string;
  status: "approved" | "pending";
  guest_count: number;
  requested_by: string;
  profiles: { full_name: string | null; email: string } | null;
};

/** Approved and pending stays touching the window, across every property. */
export function fetchCalendarBookings(
  supabase: SupabaseClient,
  window: CalendarWindow,
) {
  return supabase
    .from("bookings")
    .select(
      `id, property_id, start_date, end_date, status, guest_count, requested_by,
       profiles:requested_by ( full_name, email )`,
    )
    .in("status", ["approved", "pending"])
    .gte("end_date", window.start)
    .lte("start_date", window.end)
    .order("start_date", { ascending: true });
}

export type CalendarReminderRow = {
  id: string;
  property_id: string;
  title: string;
  notes: string | null;
  due_date: string;
  recurrence: ReminderRecurrence;
};

/**
 * Reminders across every property. Guests get an empty list from RLS rather
 * than a filter here, so there is nothing to forget to apply.
 */
export function fetchCalendarReminders(supabase: SupabaseClient) {
  return supabase
    .from("property_reminders")
    .select("id, property_id, title, notes, due_date, recurrence")
    .order("due_date", { ascending: true });
}

/** Each date a reminder falls on inside the window. */
export function reminderDates(
  reminder: Pick<CalendarReminderRow, "due_date" | "recurrence">,
  window: CalendarWindow,
): string[] {
  return expandOccurrences(
    reminder.due_date,
    reminder.recurrence,
    window.start,
    window.end,
  );
}

/** Dates already taken at one property: no names, counts or notes (PRD 15). */
export function fetchBusyRanges(supabase: SupabaseClient, propertyId: string) {
  return supabase.rpc("property_busy_ranges", { p_property_id: propertyId });
}

/** One property's calendar settings. */
export function fetchCalendarProperty(supabase: SupabaseClient, slug: string) {
  return supabase
    .from("properties")
    .select("id, slug, name, location, max_guests, peak_period_ranges")
    .eq("slug", slug)
    .single();
}

export type PendingBookingRow = {
  id: string;
  property_id: string;
  start_date: string;
  end_date: string;
  guest_count: number;
  notes: string | null;
  properties: { slug: string; name: string } | null;
  profiles: { full_name: string | null; email: string } | null;
};

/**
 * Requests waiting for approval, at every property. The notes are for whoever
 * approves them, so show a row only to a site admin or that property's admin.
 */
export function fetchPendingBookings(supabase: SupabaseClient) {
  return supabase
    .from("bookings")
    .select(
      `id, property_id, start_date, end_date, guest_count, notes,
       properties:property_id ( slug, name ),
       profiles:requested_by ( full_name, email )`,
    )
    .eq("status", "pending")
    .order("start_date", { ascending: true });
}
