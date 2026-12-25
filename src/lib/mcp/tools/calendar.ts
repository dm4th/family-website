// Calendar tools (PRD 43 s1b), through the calendar pages' own reads.
//
// Members see every stay, as on the site. A guest sees the stays they are on
// (RLS) and, for a property they can visit, which dates are taken: no names,
// guest counts or notes (PRD 15). Booking notes are never returned here.

import { z } from "zod";

import {
  calendarWindow,
  fetchBusyRanges,
  fetchCalendarBookings,
  fetchCalendarProperty,
  fetchCalendarReminders,
  reminderDates,
  type CalendarBookingRow,
  type CalendarReminderRow,
  type CalendarWindow,
} from "@/lib/calendar";
import type { PeakPeriodRange } from "@/lib/db/schema";
import { displayName } from "@/lib/display-name";
import { fetchProperties } from "@/lib/properties";
import { parseYmd, todayIso } from "@/lib/reminders";
import { defineTool, ToolRefusal } from "../registry";
import {
  READ_ONLY,
  propertyRef,
  resolveProperty,
  rows,
  type PropertyListRow,
} from "./shared";

const EVERYONE = ["member", "admin", "guest"] as const;

const dateArg = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe(`${what}, as YYYY-MM-DD.`);

/** The dates asked for, held to what the site's calendar covers. */
function range(
  from: string | undefined,
  to: string | undefined,
  covers: CalendarWindow,
  standardStart: string,
): CalendarWindow {
  const start = from ?? (to && to < standardStart ? covers.start : standardStart);
  const end = to ?? covers.end;
  if (!parseYmd(start) || !parseYmd(end)) {
    throw new ToolRefusal("That isn't a real date. Use YYYY-MM-DD.");
  }
  if (end < start) {
    throw new ToolRefusal("The end date is before the start date.");
  }
  if (start < covers.start || end > covers.end) {
    throw new ToolRefusal(
      `The site's calendar covers ${covers.start} to ${covers.end}. Ask for dates inside that.`,
    );
  }
  return { start, end };
}

export const getCalendar = defineTool({
  name: "get_calendar",
  title: "Get Calendar",
  description:
    "Who is staying where, and property reminders such as bills, for a date range (from today by default). Members see every approved and pending stay; guests see only the stays they are on. To ask whether dates are free, use get_availability. end_date is checkout day, not a night of the stay.",
  roles: EVERYONE,
  input: z.object({
    property: propertyRef.optional(),
    from: dateArg("First day"),
    to: dateArg("Last day"),
  }),
  annotations: READ_ONLY,
  async run(args, ctx) {
    const covers = calendarWindow();
    const window = range(args.from, args.to, covers, todayIso());
    const only = args.property ? await resolveProperty(ctx, args.property) : null;

    const [propertiesRes, bookingsRes, remindersRes] = await Promise.all([
      fetchProperties(ctx.supabase, { includeInactive: true }),
      fetchCalendarBookings(ctx.supabase, window),
      fetchCalendarReminders(ctx.supabase),
    ]);
    const byId = new Map(
      rows<PropertyListRow>(propertiesRes).map((p) => [
        p.id,
        { slug: p.slug, name: p.name },
      ]),
    );
    const isGuest = ctx.role === "guest";

    const stays = rows<CalendarBookingRow>(bookingsRes)
      .filter((b) => !only || b.property_id === only.id)
      .map((b) => ({
        id: b.id,
        property: byId.get(b.property_id) ?? null,
        start_date: b.start_date,
        end_date: b.end_date,
        status: b.status,
        ...(isGuest
          ? {}
          : {
              booked_by: displayName(b.profiles?.full_name),
              booked_by_you: b.requested_by === ctx.identity.userId,
              guest_count: b.guest_count,
            }),
      }));
    const reminders = rows<CalendarReminderRow>(remindersRes)
      .filter((r) => !only || r.property_id === only.id)
      .flatMap((r) =>
        reminderDates(r, window).map((date) => ({
          id: r.id,
          property: byId.get(r.property_id) ?? null,
          date,
          title: r.title,
          repeats: r.recurrence,
        })),
      )
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      from: window.start,
      to: window.end,
      stays,
      ...(isGuest ? {} : { reminders }),
      page_url: only
        ? `${ctx.origin}/properties/${only.slug}/calendar`
        : `${ctx.origin}/${isGuest ? "properties" : "calendar"}`,
    };
  },
});

type Span = { start_date: string; end_date: string };

/** The stretches between taken dates. Ends are exclusive, like a checkout day. */
function freeSpans(busy: Span[], from: string, until: string): Span[] {
  const out: Span[] = [];
  let cursor = from;
  for (const b of [...busy].sort((a, z) => a.start_date.localeCompare(z.start_date))) {
    if (b.start_date > cursor) out.push({ start_date: cursor, end_date: b.start_date });
    if (b.end_date > cursor) cursor = b.end_date;
  }
  if (cursor < until) out.push({ start_date: cursor, end_date: until });
  return out;
}

export const getAvailability = defineTool({
  name: "get_availability",
  title: "Get Availability",
  description:
    "Which dates are booked and which are free at one property, between two dates (from today by default). Shows no names. In every span, end_date is checkout day, so a new stay can start on it. For members it also gives requests still waiting for approval, the peak dates that need approval, and the guest limit.",
  roles: EVERYONE,
  input: z.object({
    property: propertyRef,
    from: dateArg("First night to check"),
    to: dateArg("Checkout day to check up to"),
  }),
  annotations: READ_ONLY,
  async run(args, ctx) {
    const window = range(args.from, args.to, calendarWindow(), todayIso());
    const { slug } = await resolveProperty(ctx, args.property);
    const { data, error } = await fetchCalendarProperty(ctx.supabase, slug);
    if (error) throw error;
    const property = data as {
      id: string;
      slug: string;
      name: string;
      max_guests: number | null;
      peak_period_ranges: PeakPeriodRange[] | null;
    };

    const overlaps = (s: Span) =>
      s.start_date < window.end && s.end_date > window.start;
    const span = ({ start_date, end_date }: Span) => ({ start_date, end_date });
    const booked = rows<Span>(await fetchBusyRanges(ctx.supabase, property.id))
      .filter(overlaps)
      .map(span);

    let forMembers = {};
    if (ctx.role !== "guest") {
      const pending = rows<CalendarBookingRow>(
        await fetchCalendarBookings(ctx.supabase, window),
      );
      forMembers = {
        awaiting_approval: pending
          .filter((b) => b.property_id === property.id && b.status === "pending")
          .filter(overlaps)
          .map(span),
        // MM-DD, every year, both ends included.
        peak_dates_needing_approval: property.peak_period_ranges ?? [],
        max_guests: property.max_guests,
      };
    }

    return {
      property: { slug: property.slug, name: property.name },
      from: window.start,
      to: window.end,
      booked,
      free: freeSpans(booked, window.start, window.end),
      ...forMembers,
      page_url: `${ctx.origin}/properties/${property.slug}/calendar`,
    };
  },
});
