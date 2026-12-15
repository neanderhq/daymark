import { calendarErrorResponse } from "../../../../server/google-calendar";
import { and, eq, gt, lt } from "drizzle-orm";

import {
  createBooking,
  invalidBookingDetailsMessage,
  SlotTakenError,
  slotTakenMessage,
  StaleBookingDetailsError,
  validateBookingInput,
} from "../../../../server/bookings";
import { getDb } from "../../../../server/db";
import { normalizeSlug } from "../../../../server/profile-validation";
import { RetiredPublicBookingLinkError, StalePublicBookingDetailsError } from "../../../../server/public-booking-identity";
import { getPublicEvent, retiredUsernameMessage } from "../../../../server/public-usernames";
import { publicJsonLimits, readPublicJsonBody } from "../../../../server/public-json-body";
import { getQuestions, hasOnlyKeys } from "../../../../server/scheduling";
import { getAvailableSlots } from "../../../../server/slots";
import { booking } from "../../../../server/schema";
import { getDateInTimezone } from "../../../../server/timezone";

const allowedKeys = ["username", "eventSlug", "startUtc", "timezone", "name", "email", "answers"];

export async function POST(request: Request) {
  const body = await readPublicJsonBody(request, publicJsonLimits.booking);
  if (body instanceof Response) return body;
  if (!body || !hasOnlyKeys(body, allowedKeys)) {
    return Response.json({ error: invalidBookingDetailsMessage }, { status: 400 });
  }
  const username = normalizeSlug(body.username);
  const eventSlug = normalizeSlug(body.eventSlug);
  if (username === null || eventSlug === null) {
    return Response.json({ error: invalidBookingDetailsMessage }, { status: 400 });
  }

  const result = await getPublicEvent(username, eventSlug);
  if (result.kind === "retired") return Response.json({ error: retiredUsernameMessage }, { status: 410 });
  if (result.kind === "missing" || !result.event.active) {
    return Response.json({ error: "This booking page isn’t available." }, { status: 404 });
  }
  const { event, host } = result;

  const questions = await getQuestions(host.id);
  const validated = validateBookingInput(body, questions);
  if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });

  const value = validated.value;
  const endUtc = new Date(value.startUtc.getTime() + event.durationMinutes * 60_000);
  const availableSlots = await getAvailableSlots({
    hostId: host.id,
    hostTimezone: host.timezone,
    durationMinutes: event.durationMinutes,
    date: getDateInTimezone(value.startUtc, value.inviteeTimezone),
    timezone: value.inviteeTimezone,
  });
  const isAvailable = availableSlots.some((slot) => slot.getTime() === value.startUtc.getTime());
  if (!isAvailable) {
    const overlaps = await getDb()
      .select({ id: booking.id })
      .from(booking)
      .where(
        and(
          eq(booking.hostId, host.id),
          eq(booking.status, "active"),
          lt(booking.startUtc, endUtc),
          gt(booking.endUtc, value.startUtc),
        ),
      )
      .limit(1);
    if (overlaps[0]) return Response.json({ error: slotTakenMessage }, { status: 409 });
    return Response.json({ error: "Choose an available time." }, { status: 400 });
  }

  try {
    const created = await createBooking({
      hostId: host.id,
      eventTypeId: event.id,
      publicLink: { username, eventSlug },
      startUtc: value.startUtc,
      endUtc,
      inviteeName: value.inviteeName,
      inviteeEmail: value.inviteeEmail,
      inviteeTimezone: value.inviteeTimezone,
      answers: value.answers,
    });
    return Response.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof RetiredPublicBookingLinkError) {
      return Response.json({ error: retiredUsernameMessage }, { status: 410 });
    }
    const calendarUnavailable = calendarErrorResponse(error);
    if (calendarUnavailable) return calendarUnavailable;
    if (error instanceof StaleBookingDetailsError || error instanceof StalePublicBookingDetailsError) {
      return Response.json({ error: "Choose an available time." }, { status: 400 });
    }
    if (error instanceof SlotTakenError) {
      return Response.json({ error: slotTakenMessage }, { status: 409 });
    }
    throw error;
  }
}
