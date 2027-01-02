import { getAuth } from "../../../../../server/auth";
import { changeBookingPlace } from "../../../../../server/bookings";
import { isRecordId } from "../../../../../server/record-id";
import { managedHost } from "../../../../../server/sharing";
import { hasOnlyKeys, normalizePlace, readJsonBody } from "../../../../../server/scheduling";
import { bookingActionErrorResponse } from "../../action-utils";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to change this meeting." }, { status: 401 });
  const { id } = await context.params;
  if (!isRecordId(id)) return Response.json({ error: "Enter a valid booking ID." }, { status: 400 });
  const body = await readJsonBody(request);
  const place = body && "location" in body && hasOnlyKeys(body, ["location"]) ? normalizePlace(body.location) : undefined;
  if (place === undefined) return Response.json({ error: "Keep the place under 500 characters." }, { status: 400 });
  const hostId = await managedHost(session.user.id, id);
  if (hostId instanceof Response) return hostId;

  try {
    await changeBookingPlace({ hostId, by: hostId === session.user.id ? undefined : session.user.name, bookingId: id, place });
    return Response.json({ location: place });
  } catch (error) {
    return bookingActionErrorResponse(error);
  }
}
