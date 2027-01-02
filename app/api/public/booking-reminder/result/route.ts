import { reportReminder } from "../../../../../server/booking-reminders";
import { readPublicJsonBody } from "../../../../../server/public-json-body";
import type { ReminderDelivery } from "../../../../../server/schema";

const isResults = (value: unknown): value is Record<string, ReminderDelivery> => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length <= 20
  && Object.entries(value).every(([to, result]) => /^[a-z0-9-]{1,40}$/.test(to) && ["sent", "refused", "unknown"].includes(result as string));

/** The sender of a reminder says what the email service answered. It needs the key that it claimed the reminder with. */
export async function POST(request: Request) {
  const body = await readPublicJsonBody(request, 4 * 1024);
  if (body instanceof Response) return body;
  const { bookingId, minutes, claimKey, results } = body ?? {};
  if (typeof bookingId !== "string" || !/^[a-f0-9-]{36}$/.test(bookingId) || !Number.isInteger(minutes) || typeof claimKey !== "string" || !/^[a-f0-9]{64}$/.test(claimKey) || !isResults(results)) {
    return new Response(null, { status: 400 });
  }
  return new Response(null, { status: await reportReminder({ bookingId, minutes: minutes as number, claimKey, results }) ? 204 : 404 });
}
