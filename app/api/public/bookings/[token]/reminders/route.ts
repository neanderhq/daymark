import { turnGuestReminders } from "../../../../../../server/booking-reminders";
import { readPublicJsonBody } from "../../../../../../server/public-json-body";
import { hasOnlyKeys } from "../../../../../../server/scheduling";

const confirmationTokenPattern = /^(?:[A-Za-z0-9_-]{32}|[a-f0-9]{48})$/;

export async function POST(request: Request, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;
  if (!confirmationTokenPattern.test(token)) return Response.json({ error: "Booking not found." }, { status: 404 });
  const body = await readPublicJsonBody(request, 1024);
  if (body instanceof Response) return body;
  if (!body || !hasOnlyKeys(body, ["on"]) || typeof body.on !== "boolean") return Response.json({ error: "Choose on or off." }, { status: 400 });
  if (!await turnGuestReminders(token, body.on)) return Response.json({ error: "This meeting has started or was cancelled." }, { status: 409 });
  return Response.json({ on: body.on });
}
