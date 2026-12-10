import { and, eq, gt, isNotNull } from "drizzle-orm";

import { availabilityDates, availabilityPayload } from "../../../../server/calendar-availability";
import { getAuth } from "../../../../server/auth";
import { calendarErrorResponse, googleBusyForDates } from "../../../../server/google-calendar";
import { getDb } from "../../../../server/db";
import { invalidSlugMessage, invalidTimezoneMessage, normalizeSlug } from "../../../../server/profile-validation";
import { getPublicEvent, retiredUsernameMessage } from "../../../../server/public-usernames";
import { getAvailableSlots } from "../../../../server/slots";
import { booking, user } from "../../../../server/schema";
import { createZonedWallCalendar, isIanaTimezone } from "../../../../server/timezone";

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
    const selector = session && rescheduleBookingId
      ? and(eq(booking.id, rescheduleBookingId), eq(booking.hostId, session.user.id))
      : rescheduleToken ? eq(booking.confirmationToken, rescheduleToken) : null;
    if (!selector) return unavailable();
    // A booking remains tied to its original host even after the public URL is retired.
    const [reschedulingBooking] = await getDb()
      .select({
        id: booking.id,
        hostId: booking.hostId,
        hostTimezone: user.timezone,
        pollId: booking.pollId,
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
  } else {
    const result = await getPublicEvent(username, eventSlug);
    if (result.kind === "retired") return Response.json({ error: retiredUsernameMessage }, { status: 410 });
    if (result.kind === "missing" || !result.event.active) {
      return Response.json({ error: "This booking page isn’t available." }, { status: 404 });
    }
    hostId = result.host.id;
    hostTimezone = result.host.timezone;
    durationMinutes = result.event.durationMinutes;
  }

  try {
    const busyTimes = await googleBusyForDates(hostId, dates);
    const hostCalendar = createZonedWallCalendar(hostTimezone);
    const payload = await availabilityPayload(dates, query.has("month"), date => getAvailableSlots({
      hostId,
      hostTimezone,
      hostCalendar,
      durationMinutes,
      date,
      timezone,
      excludeBookingId,
      applySchedulingLimits: !isPollReschedule,
      busyTimes,
    }));
    return Response.json(payload);
  } catch (error) {
    const response = calendarErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
