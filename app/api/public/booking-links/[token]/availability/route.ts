import { availabilityDates } from "../../../../../../server/calendar-availability";
import { BookingLinkAlreadyUsedError, BookingLinkNotFoundError, BookingLinkUnavailableError } from "../../../../../../server/bookings";
import { bookingLinkTokenPattern, getPublicBookingLink } from "../../../../../../server/booking-links";
import { calendarErrorResponse } from "../../../../../../server/google-calendar";
import { publicAvailability } from "../../../../../../server/public-availability";
import { isIanaTimezone } from "../../../../../../server/timezone";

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

export async function GET(request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!bookingLinkTokenPattern.test(token)) {
    return Response.json({ error: "This link is no longer available" }, { status: 404 });
  }

  const query = new URL(request.url).searchParams;
  const dates = availabilityDates(query);
  const timezone = query.get("tz");
  if (!dates) return Response.json({ error: "Choose a date." }, { status: 400 });
  if (!isIanaTimezone(timezone)) return Response.json({ error: "Choose a time zone from the list." }, { status: 400 });

  try {
    const link = await getPublicBookingLink(token);
    const payload = await publicAvailability({
      hostId: link.hostId,
      eventTypeId: link.eventTypeId,
      hostTimezone: link.hostTimezone,
      durationMinutes: link.durationMinutes,
      dates,
      timezone,
      month: query.has("month"),
      proposedStarts: link.proposedStarts ?? undefined,
    });
    return Response.json(payload);
  } catch (error) {
    return unavailableResponse(error) ?? calendarErrorResponse(error) ?? Response.json({ error: "The free times could not be loaded. Try again." }, { status: 500 });
  }
}
