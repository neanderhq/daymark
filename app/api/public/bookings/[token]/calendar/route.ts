import { and, eq, exists, or } from "drizzle-orm";

import { getDb } from "../../../../../../server/db";
import { booking, bookingAttendee, bookingLink, eventType, poll } from "../../../../../../server/schema";
import { bookingRevision, meetingFields, meetingLocation, meetingTitle } from "../../../../../../server/meeting-details";
import { calendarFile } from "../../../../../../server/calendar-file";

export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [record] = await getDb().select({
    id: booking.id, start: booking.startUtc, end: booking.endUtc, stamp: booking.updatedAt,
    history: booking.rescheduleHistory, placeChanges: booking.placeChanges, ...meetingFields,
  }).from(booking).leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .leftJoin(poll, eq(booking.pollId, poll.id))
    .where(and(or(eq(booking.confirmationToken, token), exists(getDb().select({ id: bookingAttendee.id }).from(bookingAttendee)
      .where(and(eq(bookingAttendee.bookingId, booking.id), eq(bookingAttendee.token, token))))), eq(booking.status, "active"))).limit(1);

  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
  if (!record) return new Response("Calendar file unavailable.", { status: 404, headers });
  return new Response(calendarFile({
    ...record, revision: bookingRevision(record), name: meetingTitle(record), location: meetingLocation(record),
  }), { headers: { ...headers, "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": "attachment; filename=meeting.ics" } });
}
