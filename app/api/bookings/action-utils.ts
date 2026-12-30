import { calendarErrorResponse } from "../../../server/google-calendar";
import {
  BookingNotAvailableError,
  BookingNotFoundError,
  OneOffBookingCannotRescheduleError,
  TooManyMovesError,
  SlotTakenError,
  StaleBookingDetailsError,
} from "../../../server/bookings";

export function parseUtcStart(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const startUtc = new Date(timestamp);
  return startUtc.toISOString() === value ? startUtc : null;
}

export function bookingActionErrorResponse(error: unknown) {
  const unavailable = calendarErrorResponse(error);
  if (unavailable) return unavailable;
  if (error instanceof BookingNotFoundError) {
    return Response.json({ error: "Booking not found." }, { status: 404 });
  }
  if (error instanceof SlotTakenError) return Response.json({ error: error.message }, { status: 409 });
  if (error instanceof BookingNotAvailableError) {
    return Response.json({ error: "This booking can no longer be changed." }, { status: 409 });
  }
  if (error instanceof OneOffBookingCannotRescheduleError || error instanceof TooManyMovesError) {
    return Response.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof StaleBookingDetailsError) {
    return Response.json({ error: "Choose an available time in the future." }, { status: 409 });
  }
  return Response.json({ error: "We couldn’t change this booking. Try again." }, { status: 500 });
}
