import Link from "next/link";
import { notFound } from "next/navigation";

import { createClient } from "@/lib/supabase/server";
import { canManageProperty } from "@/lib/property-auth";
import { resolveViewer } from "@/lib/guest";
import { buildIcsFeedLinks, getSiteOrigin } from "@/lib/ics";
import {
  calendarWindow,
  fetchBusyRanges,
  fetchCalendarProperty,
  fetchMyStays,
  reminderDates,
  type MyStayRow,
} from "@/lib/calendar";
import {
  formatLongDate,
  formatPeakWindow,
  formatStayRange,
} from "@/lib/dates";
import { todayIso } from "@/lib/reminders";
import {
  Eyebrow,
  LedgerPanel,
  PageIntro,
  SectionRule,
} from "@/components/shell";
import { Button } from "@/components/ui/button";
import { SubscribeToCalendar } from "@/components/subscribe-to-calendar";
import type { PeakPeriodRange } from "@/lib/db/schema";

import { BookingRequestForm } from "./_components/booking-request-form";
import { AdminBookingRow } from "./_components/admin-booking-row";
import { OwnBookingCancel } from "./_components/own-booking-cancel";
import { MonthCalendar, type CalendarBand } from "./_components/month-calendar";
import {
  RemindersPanel,
  type ReminderRow,
} from "./_components/reminders-panel";

export const dynamic = "force-dynamic";

type Params = Promise<{ slug: string }>;

type BookingRow = {
  id: string;
  start_date: string;
  end_date: string;
  guest_count: number;
  notes: string | null;
  status: "pending" | "approved" | "declined" | "cancelled";
  requested_by: string;
  approved_by: string | null;
  cancellation_notes: string | null;
  profiles: { full_name: string | null; email: string } | null;
};

export default async function PropertyCalendarPage({
  params,
}: {
  params: Params;
}) {
  const { slug } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) notFound();

  const { data: property, error } = await fetchCalendarProperty(supabase, slug);
  if (error || !property) notFound();

  // Guests get a redacted busy/free calendar: which dates are taken, but no
  // names, guest counts, notes, booking form, or agenda. Member identities are
  // never exposed (PRD 15). property_busy_ranges() re-checks can_view_property,
  // so a guest can't probe a non-granted property's schedule.
  const viewer = await resolveViewer();
  if (viewer?.isGuest) {
    const [{ data: busy }, { data: mine }] = await Promise.all([
      fetchBusyRanges(supabase, property.id),
      fetchMyStays(supabase),
    ]);
    const today = todayIso();
    const myStays = ((mine ?? []) as MyStayRow[]).filter(
      (s) => s.property_id === property.id && s.end_date >= today,
    );
    const busyBands: CalendarBand[] = (
      (busy ?? []) as { start_date: string; end_date: string }[]
    ).map((r, i) => ({
      id: `busy-${i}`,
      startIso: r.start_date,
      endIso: r.end_date,
      status: "approved" as const,
      label: "Booked",
    }));

    return (
      <div className="flex flex-col gap-14">
        <PageIntro
          mode="operations"
          eyebrow="Calendar"
          title={property.name}
          context={
            property.location ? `Availability · ${property.location}` : "Availability"
          }
          action={
            <Button asChild variant="outline" size="sm">
              <Link href={`/properties/${property.slug}`}>Back to Property</Link>
            </Button>
          }
        />
        {myStays.length > 0 && (
          <LedgerPanel className="px-5 py-6 sm:px-6 sm:py-7">
            <Eyebrow className="mb-1">Your stay</Eyebrow>
            <ul className="flex flex-col gap-2">
              {myStays.map((s) => (
                <li key={s.id} className="text-base text-foreground">
                  Arrive {formatLongDate(s.start_date)}, leave{" "}
                  {formatLongDate(s.end_date)}
                  {s.status === "pending" && (
                    <span className="block text-sm text-foreground-muted">
                      These dates are still waiting for approval.
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </LedgerPanel>
        )}
        <LedgerPanel className="px-5 py-6 sm:px-6 sm:py-7">
          <Eyebrow className="mb-1">Availability</Eyebrow>
          <p className="mb-5 text-sm text-foreground-muted">
            Shaded dates are already booked. Reach out to your host to plan your
            stay.
          </p>
          <MonthCalendar bands={busyBands} />
        </LedgerPanel>
      </div>
    );
  }

  const { ok: canAdmin } = await canManageProperty(property.id);

  // Calendar-subscription links for this property's feed, keyed to the
  // viewer's personal feed token.
  const { data: feedToken } = await supabase.rpc("my_calendar_token");
  const feedLinks = feedToken
    ? buildIcsFeedLinks(await getSiteOrigin(), property.slug, feedToken as string)
    : null;

  // Pull a generous window so the calendar can scroll freely without refetch.
  // Bookings outside ±6 months are reachable via the agenda list.
  const window = calendarWindow();

  const { data: bookingsRaw } = await supabase
    .from("bookings")
    .select(
      `id, start_date, end_date, guest_count, notes, status, requested_by,
       approved_by, cancellation_notes,
       profiles:requested_by ( full_name, email )`,
    )
    .eq("property_id", property.id)
    .gte("end_date", window.start)
    .lte("start_date", window.end)
    .order("start_date", { ascending: true });

  const bookings = (bookingsRaw ?? []) as unknown as BookingRow[];

  const visibleBookings = bookings.filter(
    (b) => b.status === "approved" || b.status === "pending",
  );
  const bands: CalendarBand[] = visibleBookings.map((b) => ({
    id: b.id,
    startIso: b.start_date,
    endIso: b.end_date,
    status: b.status as "approved" | "pending",
    label: (b.profiles?.full_name ?? b.profiles?.email ?? "—").split(" ")[0],
  }));
  const pendingBands = bookings
    .filter((b) => b.status === "pending")
    .map((b) => ({ startIso: b.start_date, endIso: b.end_date }));

  // Reminders (PRD 32, slice 3). Guests never reach this code — the guest
  // branch returned above — and RLS refuses them the rows besides.
  const { data: remindersRaw } = await supabase
    .from("property_reminders")
    .select("id, title, notes, due_date, recurrence")
    .eq("property_id", property.id)
    .order("due_date", { ascending: true });
  const reminders = (remindersRaw ?? []) as ReminderRow[];

  // One stored reminder can occupy many squares in the visible window, so the
  // rule is expanded here rather than stored expanded. Same function the feed
  // uses, so the site and a subscribed calendar can't disagree about the date.
  const reminderBands: CalendarBand[] = reminders.flatMap((r) =>
    reminderDates(r, window).map((iso) => ({
      id: `reminder-${r.id}-${iso}`,
      startIso: iso,
      endIso: iso,
      status: "approved" as const,
      kind: "reminder" as const,
      label: r.title,
    })),
  );

  const peakRanges = (property.peak_period_ranges ?? []) as PeakPeriodRange[];
  const pending = bookings.filter((b) => b.status === "pending");
  const upcomingApproved = bookings.filter(
    (b) => b.status === "approved" && b.end_date >= window.start,
  );
  const myBookings = bookings.filter(
    (b) =>
      b.requested_by === user.id &&
      (b.status === "pending" || b.status === "approved"),
  );

  return (
    <div className="flex flex-col gap-14">
      <PageIntro
        mode="operations"
        eyebrow="Calendar"
        title={property.name}
        context={
          property.location ? `Bookings · ${property.location}` : "Bookings"
        }
        action={
          <Button asChild variant="outline" size="sm">
            <Link href={`/properties/${property.slug}`}>Back to Property</Link>
          </Button>
        }
      />

      {canAdmin && pending.length > 0 && (
        <LedgerPanel className="px-0 py-0 sm:px-0 sm:py-0">
          <div className="flex items-baseline justify-between border-b border-border px-5 py-4 sm:px-6">
            <div>
              <Eyebrow>Pending requests</Eyebrow>
              <h2 className="font-display text-xl leading-tight text-foreground">
                Awaiting Your Call
              </h2>
            </div>
            <span className="text-xs text-foreground-subtle">
              {pending.length} request{pending.length === 1 ? "" : "s"}
            </span>
          </div>
          <ul className="divide-y divide-border">
            {pending.map((b) => (
              <li
                key={b.id}
                className="flex flex-wrap items-start justify-between gap-3 px-5 py-4 sm:px-6"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-foreground">
                    {formatStayRange(b.start_date, b.end_date)}
                  </p>
                  <p className="mt-1 text-xs text-foreground-subtle">
                    {b.profiles?.full_name ?? b.profiles?.email ?? "Unknown"} ·{" "}
                    {b.guest_count} guest{b.guest_count === 1 ? "" : "s"}
                  </p>
                  {b.notes && (
                    <p className="mt-2 text-xs italic text-foreground-muted">
                      {b.notes}
                    </p>
                  )}
                </div>
                <AdminBookingRow bookingId={b.id} mode="pending" />
              </li>
            ))}
          </ul>
        </LedgerPanel>
      )}

      <div className="grid gap-12 lg:grid-cols-[2fr_1fr] lg:gap-16">
        <div className="flex flex-col gap-8">
          {property.status === "inactive" ? (
            <>
              <p className="text-sm text-foreground-muted">
                This property is retired, so it can&apos;t be booked.
              </p>
              <MonthCalendar bands={[...bands, ...reminderBands]} />
            </>
          ) : (
            <BookingRequestForm
              propertyId={property.id}
              // Reminders ride along on the same grid so a member picking dates
              // can see the bill that lands mid-stay. They're display-only here;
              // booking conflict math runs off `pendingBands` and the server.
              bands={[...bands, ...reminderBands]}
              maxGuests={property.max_guests ?? null}
              peakRanges={peakRanges}
              pendingBands={pendingBands}
              inMaintenance={property.status === "maintenance"}
            />
          )}
        </div>

        <aside className="flex flex-col gap-10 lg:sticky lg:top-24 lg:self-start">
          <LedgerPanel className="px-0 py-0 sm:px-0 sm:py-0">
            <RemindersPanel
              propertyId={property.id}
              propertySlug={property.slug}
              reminders={reminders}
            />
          </LedgerPanel>

          <LedgerPanel className="px-0 py-0 sm:px-0 sm:py-0">
            <div className="border-b border-border px-5 py-4 sm:px-6">
              <Eyebrow>Your bookings</Eyebrow>
              <h3 className="font-display text-lg leading-tight text-foreground">
                Your Stays
              </h3>
            </div>
            {myBookings.length === 0 ? (
              <p className="px-5 py-6 text-sm italic text-foreground-subtle sm:px-6">
                You haven&apos;t booked this property yet.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {myBookings.map((b) => (
                  <li
                    key={b.id}
                    className="flex flex-wrap items-start justify-between gap-3 px-5 py-4 sm:px-6"
                  >
                    <div>
                      <p className="text-sm text-foreground">
                        {formatStayRange(b.start_date, b.end_date)}
                      </p>
                      <p className="mt-1 text-xs text-foreground-subtle capitalize">
                        {b.status}
                      </p>
                    </div>
                    <OwnBookingCancel bookingId={b.id} />
                  </li>
                ))}
              </ul>
            )}
          </LedgerPanel>

          {feedLinks && (
            <LedgerPanel className="px-5 py-6 sm:px-6 sm:py-7">
              <Eyebrow className="mb-3">Subscribe</Eyebrow>
              <SubscribeToCalendar
                links={feedLinks}
                blurb={`Add ${property.name}'s approved bookings to your calendar. Apps refresh every few hours, so new bookings aren't instant.`}
              />
            </LedgerPanel>
          )}

          {peakRanges.length > 0 && (
            <LedgerPanel className="px-5 py-6 sm:px-6 sm:py-7">
              <Eyebrow className="mb-3">Peak windows</Eyebrow>
              <p className="text-xs text-foreground-subtle">
                These dates require admin approval each year.
              </p>
              <ul className="mt-3 flex flex-col gap-1 text-sm text-foreground">
                {peakRanges.map((r, i) => (
                  <li key={i}>
                    {formatPeakWindow(r)}
                  </li>
                ))}
              </ul>
            </LedgerPanel>
          )}
        </aside>
      </div>

      <SectionRule label="The agenda" />

      <section className="flex flex-col gap-4">
        <header className="flex items-baseline justify-between gap-4">
          <h2 className="font-display text-2xl leading-tight text-foreground sm:text-[1.75rem]">
            Upcoming Approved Bookings
          </h2>
          <p className="text-xs text-foreground-subtle">
            Window: ±6 months from today
          </p>
        </header>
        {upcomingApproved.length === 0 ? (
          <p className="text-sm italic text-foreground-subtle">
            No approved bookings yet.
          </p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {upcomingApproved.map((b) => (
              <li
                key={b.id}
                className="flex flex-wrap items-baseline justify-between gap-3 py-3"
              >
                <div>
                  <p className="text-sm text-foreground">
                    {formatStayRange(b.start_date, b.end_date)}
                  </p>
                  <p className="mt-1 text-xs text-foreground-subtle">
                    {b.profiles?.full_name ?? b.profiles?.email ?? "—"} ·{" "}
                    {b.guest_count} guest{b.guest_count === 1 ? "" : "s"}
                  </p>
                </div>
                {(canAdmin || b.requested_by === user.id) && (
                  <span className="text-xs text-foreground-subtle">
                    {b.requested_by === user.id ? "you" : "approved"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
