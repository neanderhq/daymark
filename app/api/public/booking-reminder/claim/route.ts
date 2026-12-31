import { claimEarlierReminder, claimReminder } from "../../../../../server/booking-reminders";
import { readPublicJsonBody } from "../../../../../server/public-json-body";

const isId = (value: unknown) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const isKey = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

/** Only the scheduler's entry holds the key. It works once, and only while the meeting is as it was then. */
export async function POST(request: Request) {
  const body = await readPublicJsonBody(request, 1024);
  if (body instanceof Response) return body;
  const { bookingId, minutes, token, recipient, startsAt, claimKey } = body ?? {};
  if (!isId(bookingId)) return new Response(null, { status: 400 });
  if (minutes !== undefined) {
    if (!Number.isInteger(minutes) || !isKey(claimKey)) return new Response(null, { status: 400 });
    const messages = await claimReminder({ bookingId: bookingId as string, minutes: minutes as number, claimKey: claimKey as string });
    return messages.length ? Response.json({ messages }, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(token) ||
      typeof recipient !== "string" ||
      typeof startsAt !== "string" || !Number.isFinite(Date.parse(startsAt)) ||
      (claimKey !== undefined && !isKey(claimKey))) {
    return new Response(null, { status: 400 });
  }
  const claimed = await claimEarlierReminder({ bookingId: bookingId as string, token, recipient, startsAt, claimKey: claimKey as string | undefined });
  return new Response(null, { status: claimed ? 204 : 404 });
}
