import { claimBookingReminder } from "../../../../../server/booking-reminders";
import { readPublicJsonBody } from "../../../../../server/public-json-body";

export async function POST(request: Request) {
  const body = await readPublicJsonBody(request, 1024);
  if (body instanceof Response) return body;
  const { bookingId, token, recipient, startsAt, claimKey } = body ?? {};
  if (typeof bookingId !== "string" || !/^[a-f0-9-]{36}$/.test(bookingId) ||
      typeof token !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(token) ||
      typeof recipient !== "string" ||
      typeof startsAt !== "string" || !Number.isFinite(Date.parse(startsAt)) ||
      (claimKey !== undefined && (typeof claimKey !== "string" || !/^[a-f0-9]{64}$/.test(claimKey)))) {
    return new Response(null, { status: 400 });
  }
  const claimed = await claimBookingReminder({ bookingId, token, recipient, startsAt, claimKey });
  return new Response(null, { status: claimed ? 204 : 404 });
}
