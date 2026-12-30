import { trustedClientSource } from "../../../../../server/client-source";
import { bookingEmailConfigured } from "../../../../../server/booking-email";
import { calendarErrorResponse } from "../../../../../server/google-calendar";
import {
  BookingLinkAlreadyUsedError,
  BookingLinkNotFoundError,
  BookingLinkUnavailableError,
  SlotTakenError,
  StaleBookingDetailsError,
  createPublicBooking,
  invalidBookingDetailsMessage,
  slotTakenMessage,
  validateBookingInput,
} from "../../../../../server/bookings";
import {
  bookingLinkTokenPattern,
  getPublicBookingLink,
} from "../../../../../server/booking-links";
import { publicJsonLimits, readPublicJsonBody } from "../../../../../server/public-json-body";
import { BroughtError, readBrought } from "../../../../../server/brought";
import { getQuestions, hasOnlyKeys } from "../../../../../server/scheduling";
import { getAvailableProposedStarts, getAvailableSlots, getSchedule } from "../../../../../server/slots";
import { getDateInTimezone } from "../../../../../server/timezone";

type RouteContext = { params: Promise<{ token: string }> };

function unavailableResponse(error: unknown) {
  if (error instanceof BookingLinkAlreadyUsedError) {
    return Response.json({ error: "This link has already been used" }, { status: 410 });
  }
  if (error instanceof BookingLinkUnavailableError) {
    return Response.json({ error: "This link is no longer available" }, { status: 410 });
  }
  if (error instanceof BookingLinkNotFoundError) {
    return Response.json({ error: "This link is no longer available" }, { status: 404 });
  }
  return null;
}

export async function GET(_request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!bookingLinkTokenPattern.test(token)) {
    return Response.json({ error: "This link is no longer available" }, { status: 404 });
  }

  try {
    const link = await getPublicBookingLink(token);
    const questions = link.kind === "event_type" ? await getQuestions(link.eventTypeId) : [];
    const { rules } = await getSchedule(link.hostId, link.eventTypeId);
    return Response.json({
      requiresCode: link.kind === "event_type" && link.requireEmailCode,
      bringsOthers: link.kind === "event_type" && link.bringsOthers,
      canSendEmail: bookingEmailConfigured(),
      kind: link.kind,
      bookingHorizonDays: rules.bookingHorizonDays,
      host: { name: link.hostName, timezone: link.hostTimezone, username: link.username, ...link.pictures },
      meeting: {
        name: link.name,
        durationMinutes: link.durationMinutes,
        description: link.description,
        location: link.location,
      },
      questions,
      ...(link.kind === "one_off" ? { proposedStarts: link.proposedStarts.map((start) => start.toISOString()) } : {}),
    });
  } catch (error) {
    return unavailableResponse(error) ?? Response.json({ error: "This link could not be opened. Try again." }, { status: 500 });
  }
}

export async function POST(request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!bookingLinkTokenPattern.test(token)) {
    return Response.json({ error: "This link is no longer available" }, { status: 404 });
  }

  const body = await readPublicJsonBody(request, publicJsonLimits.booking);
  if (body instanceof Response) return body;
  const allowedKeys = ["name", "email", "timezone", "startUtc", "answers", "verificationCode", "resendCode", "people"];
  if (!body || !hasOnlyKeys(body, allowedKeys)) {
    return Response.json({ error: invalidBookingDetailsMessage }, { status: 400 });
  }

  try {
    const link = await getPublicBookingLink(token);
    const questions = link.kind === "event_type" ? await getQuestions(link.eventTypeId) : [];
    const validated = validateBookingInput(body, questions);
    if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });

    const { startUtc, inviteeTimezone } = validated.value;
    const { hostId, hostTimezone, durationMinutes } = link;
    const query = { hostId, hostTimezone, durationMinutes };
    // Check local eligibility before issuing proof or reading the provider.
    const available = link.kind === "one_off"
      ? await getAvailableProposedStarts({
        ...query, starts: link.proposedStarts.filter(start => start.getTime() === startUtc.getTime()),
      })
      : await getAvailableSlots({
        ...query, eventTypeId: link.eventTypeId, date: getDateInTimezone(startUtc, inviteeTimezone), timezone: inviteeTimezone,
      });
    if (!available.some(start => start.getTime() === startUtc.getTime())) throw new StaleBookingDetailsError();

    return await createPublicBooking({
      hostId,
      bookingLinkId: link.id,
      ...(link.eventTypeId ? { eventTypeId: link.eventTypeId } : {}),
      startUtc,
      endUtc: new Date(startUtc.getTime() + durationMinutes * 60_000),
      inviteeName: validated.value.inviteeName,
      inviteeEmail: validated.value.inviteeEmail,
      inviteeTimezone,
      answers: validated.value.answers,
      brought: readBrought(body.people, validated.value.inviteeEmail),
    }, { verificationCode: body.verificationCode, resendCode: body.resendCode === true, sender: trustedClientSource(request.headers) });
  } catch (error) {
    if (error instanceof BroughtError) return Response.json({ error: error.message }, { status: error.status });
    const calendarUnavailable = calendarErrorResponse(error);
    if (calendarUnavailable) return calendarUnavailable;
    const unavailable = unavailableResponse(error);
    if (unavailable) return unavailable;
    if (error instanceof SlotTakenError) return Response.json({ error: slotTakenMessage }, { status: 409 });
    if (error instanceof StaleBookingDetailsError) return Response.json({ error: error.message }, { status: 409 });
    return Response.json({ error: "The meeting could not be booked. Try again." }, { status: 500 });
  }
}
