import { WorkspaceHeader } from "@/app/components/workspace-header";
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger } from "@/components/ui/dialog";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { and, asc, desc, eq, gt, lte } from "drizzle-orm";

import { BookingActions } from "../../components/booking-confirmation-actions";
import { EmptyState, PageHeader } from "../../components/ui";
import { getAuth } from "../../../server/auth";
import { getDb } from "../../../server/db";
import { booking, bookingLink, eventType, poll, user } from "../../../server/schema";
import { getAvailabilityRules } from "../../../server/slots";
import { formatInstant } from "../../../server/timezone";
import { Badge } from "../../../components/ui/badge";

export const dynamic = "force-dynamic";

type BookingView = "upcoming" | "past" | "cancelled";

const bookingViews: { id: BookingView; label: string }[] = [
  { id: "upcoming", label: "Upcoming" },
  { id: "past", label: "Past" },
  { id: "cancelled", label: "Cancelled" },
];

function getView(value: string | string[] | undefined): BookingView {
  const requestedView = Array.isArray(value) ? value[0] : value;
  return bookingViews.some((view) => view.id === requestedView) ? requestedView as BookingView : "upcoming";
}

export default async function BookingsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[]; page?: string }>;
}) {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/login");

  const now = new Date();
  const { view: requestedView, page: requestedPage } = await searchParams;
  const view = getView(requestedView);
  const [profile] = await getDb()
    .select({ timezone: user.timezone })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  const rules = await getAvailabilityRules(session.user.id);
  const bookingConditions = [eq(booking.hostId, session.user.id)];
  if (view === "upcoming") {
    bookingConditions.push(eq(booking.status, "active"), gt(booking.startUtc, now));
  } else if (view === "past") {
    bookingConditions.push(eq(booking.status, "active"), lte(booking.startUtc, now));
  } else {
    bookingConditions.push(eq(booking.status, "cancelled"));
  }

  const pageSize = 8;
  const page = /^[1-9]\d{0,5}$/.test(requestedPage ?? "") ? Number(requestedPage) : 1;
  const pageHref = (n: number) => `/dashboard/bookings?view=${view}&page=${n}`;
  const results = await getDb()
    .select({
      id: booking.id,
      pollId: booking.pollId,
      startUtc: booking.startUtc,
      endUtc: booking.endUtc,
      inviteeName: booking.inviteeName,
      inviteeEmail: booking.inviteeEmail,
      status: booking.status,
      bookingLinkKind: bookingLink.kind,
      meetingName: bookingLink.meetingName,
      meetingDescription: bookingLink.description,
      meetingLocation: bookingLink.location,
      meetingDurationMinutes: bookingLink.durationMinutes,
      eventTypeName: eventType.name,
      eventSlug: eventType.slug,
      durationMinutes: eventType.durationMinutes,
      pollTitle: poll.title,
      username: user.username,
    })
    .from(booking)
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(poll, eq(booking.pollId, poll.id))
    .innerJoin(user, eq(booking.hostId, user.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .where(and(...bookingConditions))
    .orderBy(view === "upcoming" ? asc(booking.startUtc) : desc(booking.startUtc), asc(booking.id))
    .limit(pageSize + 1).offset((page - 1) * pageSize);
  if (!results.length && page > 1) redirect(pageHref(1));
  const bookings = results.slice(0, pageSize);
  const hostTimezone = profile?.timezone ?? session.user.timezone;
  const descriptions: Record<BookingView, string> = {
    upcoming: "Upcoming meetings with your invitees.",
    past: "Meetings that have already started.",
    cancelled: "Meetings that you or your invitees cancelled.",
  };

  return (
    <div className="app-shell">
      <WorkspaceHeader user={{ id: session.user.id, image: session.user.image ?? undefined, name: session.user.name, email: session.user.email }} />
      <div className="dashboard-content scheduling-content">
        <PageHeader eyebrow="Your workspace" title="Bookings" description={descriptions[view]} />
        <nav className="booking-tabs" aria-label="Booking history">
          {bookingViews.map((item) => (
            <Link
              key={item.id}
              className="booking-tab"
              href={item.id === "upcoming" ? "/dashboard/bookings" : `/dashboard/bookings?view=${item.id}`}
              aria-current={view === item.id ? "page" : undefined}
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <p className="timezone-note">Time zone: {hostTimezone}</p>
        {bookings.length > 0 ? (
          <div className="booking-table" data-panel="">
            <table aria-label="Bookings">
              <thead><tr>
                <th scope="col">Invitee</th>
                <th scope="col">Meeting</th>
                <th scope="col">Date and time</th>
                <th scope="col">Status</th>
              </tr></thead>
              <tbody>
                {bookings.map((item) => {
                  const sourceLabel = item.bookingLinkKind === "one_off"
                    ? `One-off meeting${item.meetingName ? ` · ${item.meetingName}` : ""}`
                    : item.pollTitle
                      ? `Meeting poll · ${item.pollTitle}`
                      : item.bookingLinkKind === "event_type"
                        ? "Single-use link"
                        : item.eventTypeName ?? "Event booking";
                  const status = item.status === "cancelled" ? "Cancelled" : view === "past" ? "Past" : "Confirmed";
                  const start = formatInstant(item.startUtc, hostTimezone);
                  return (
                    <tr key={item.id}>
                      <td>
                        <Dialog>
                          <DialogTrigger className="booking-open" aria-label={`View booking for ${item.inviteeName}, ${start}`}>
                            {item.inviteeName}
                          </DialogTrigger>
                          <DialogContent drawer data-drawer="" data-motion="drawer" className="booking-drawer">
                            <DialogTitle>Booking details</DialogTitle>
                            <div className="booking-drawer-body">
                              <DialogDescription>{sourceLabel}</DialogDescription>
                              <h2>{item.inviteeName}</h2>
                              <p>{item.inviteeEmail}</p>
                              <dl>
                                <dt>Start</dt><dd>{start}</dd>
                                <dt>End</dt><dd>{formatInstant(item.endUtc, hostTimezone)}</dd>
                                <dt>Time zone</dt><dd>{hostTimezone}</dd>
                                <dt>Status</dt><dd>{status}</dd>
                              </dl>
                              {item.bookingLinkKind === "one_off" && item.meetingDescription && <p>{item.meetingDescription}</p>}
                              {item.bookingLinkKind === "one_off" && item.meetingLocation && <p>Location: {item.meetingLocation}</p>}
                              <Link className="text-link" href={`/dashboard/bookings/${item.id}?view=${view}${page > 1 ? `&page=${page}` : ""}`}>
                                View full booking
                              </Link>
                              {view === "upcoming" && (
                                <BookingActions
                                  authorization={{ kind: "host", bookingId: item.id }}
                                  username={item.bookingLinkKind === "one_off" ? null : item.username}
                                  eventSlug={item.eventSlug ?? ""}
                                  durationMinutes={item.meetingDurationMinutes ?? item.durationMinutes ?? Math.round((item.endUtc.getTime() - item.startUtc.getTime()) / 60000)}
                                  timezone={hostTimezone}
                                  timezones={[hostTimezone]}
                                  horizonDays={item.pollId ? null : rules.bookingHorizonDays}
                                  inline
                                />
                              )}
                            </div>
                          </DialogContent>
                        </Dialog>
                        <span className="booking-email">{item.inviteeEmail}</span>
                      </td>
                      <td>{sourceLabel}</td>
                      <td><time dateTime={item.startUtc.toISOString()}>{start}</time></td>
                      <td><Badge variant={item.status === "cancelled" ? "outline" : "secondary"}>{status}</Badge></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title={view === "upcoming" ? "No upcoming bookings" : view === "past" ? "No past bookings" : "No cancelled bookings"}
            description={view === "upcoming" ? "When invitees book a time, it will show up here." : "Bookings in this section will appear here."}
          />
        )}
        {(page > 1 || results.length > pageSize) && (
          <nav aria-label="Booking pages" className="mt-5 flex items-center justify-end gap-4 text-sm">
            {page > 1 && <Link className="text-link" href={pageHref(page - 1)}>Previous</Link>}
            <span>Page {page}</span>
            {results.length > pageSize && <Link className="text-link" href={pageHref(page + 1)}>Next</Link>}
          </nav>
        )}
      </div>
    </div>
  );
}

export const metadata = { title: "Bookings" };
