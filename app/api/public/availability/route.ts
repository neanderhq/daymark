import { and, eq, gt, isNotNull } from "drizzle-orm";

import { availabilityDates } from "../../../../server/calendar-availability";
import { getAuth } from "../../../../server/auth";
import { calendarErrorResponse } from "../../../../server/google-calendar";
import { getDb } from "../../../../server/db";
import { invalidSlugMessage, invalidTimezoneMessage, normalizeSlug } from "../../../../server/profile-validation";
import { getPublicEvent, retiredUsernameMessage } from "../../../../server/public-usernames";
import { publicAvailability } from "../../../../server/public-availability";
import { booking, user } from "../../../../server/schema";
import { bookingAccess } from "../../../../server/sharing";
import { isIanaTimezone } from "../../../../server/timezone";

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const username = normalizeSlug(query.get("username"));
  const eventSlug = normalizeSlug(query.get("eventSlug"));
  if (username === null || eventSlug === null) {
    return Response.json({ error: invalidSlugMessage }, { status: 400 });
  }

  const dates = availabilityDates(query);
  if (!dates) return Response.json({ error: "Choose a date." }, { status: 400 });

  const timezone = query.get("tz");
  if (!isIanaTimezone(timezone)) {
    return Response.json({ error: invalidTimezoneMessage }, { status: 400 });
  }

  const rescheduleBookingId = query.get("rescheduleBookingId");
  const rescheduleToken = query.get("rescheduleToken");
  let hostId: string;
  let eventTypeId: string | null;
  let hostTimezone: string;
  let durationMinutes: number;
  let isPollReschedule = false;
  let excludeBookingId: string | undefined;
  if (rescheduleBookingId || rescheduleToken) {
    if (rescheduleBookingId && rescheduleToken) {
      return Response.json({ error: "This booking is no longer available to change." }, { status: 400 });
    }
    const unavailable = () => Response.json({ error: "This booking is no longer available to change." }, { status: 404 });
    const session = rescheduleBookingId ? await getAuth().api.getSession({ headers: request.headers }) : null;
    const access = session && rescheduleBookingId ? await bookingAccess(session.user.id, rescheduleBookingId) : null;
    const selector = access && access.level !== "read"
      ? and(eq(booking.id, rescheduleBookingId!), eq(booking.hostId, access.hostId))
      : rescheduleToken ? eq(booking.confirmationToken, rescheduleToken) : null;
    if (!selector) return unavailable();
    // A booking remains tied to its original host even after the public URL is retired.
    const [reschedulingBooking] = await getDb()
      .select({
        id: booking.id,
        hostId: booking.hostId,
        hostTimezone: user.timezone,
        pollId: booking.pollId,
        eventTypeId: booking.eventTypeId,
        startUtc: booking.startUtc,
        endUtc: booking.endUtc,
      })
      .from(booking)
      .innerJoin(user, eq(user.id, booking.hostId))
      .where(and(selector, eq(booking.status, "active"), isNotNull(booking.eventTypeId), gt(booking.startUtc, new Date())))
      .limit(1);
    if (!reschedulingBooking) return unavailable();
    hostId = reschedulingBooking.hostId;
    hostTimezone = reschedulingBooking.hostTimezone;
    durationMinutes = (reschedulingBooking.endUtc.getTime() - reschedulingBooking.startUtc.getTime()) / 60_000;
    excludeBookingId = reschedulingBooking.id;
    isPollReschedule = reschedulingBooking.pollId !== null;
    eventTypeId = isPollReschedule ? null : reschedulingBooking.eventTypeId;
  } else {
    const result = await getPublicEvent(username, eventSlug);
    if (result.kind === "retired") return Response.json({ error: retiredUsernameMessage }, { status: 410 });
    if (result.kind === "missing" || !result.event.active) {
      return Response.json({ error: "This booking page isn’t available." }, { status: 404 });
    }
    hostId = result.host.id;
    eventTypeId = result.event.id;
    hostTimezone = result.host.timezone;
    durationMinutes = result.event.durationMinutes;
  }

  try {
    const payload = await publicAvailability({
      hostId,
      eventTypeId,
      hostTimezone,
      durationMinutes,
      dates,
      timezone,
      month: query.has("month"),
      excludeBookingId,
      applySchedulingLimits: !isPollReschedule,
    });
    return Response.json(payload);
  } catch (error) {
    const response = calendarErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
