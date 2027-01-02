import { getAuth } from "../../../../../server/auth";
import { rescheduleBookingAsHost } from "../../../../../server/bookings";
import { isRecordId } from "../../../../../server/record-id";
import { managedHost } from "../../../../../server/sharing";
import { hasOnlyKeys, readJsonBody } from "../../../../../server/scheduling";
import { bookingActionErrorResponse, parseUtcStart } from "../../action-utils";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to reschedule this booking." }, { status: 401 });

  const { id } = await context.params;
  if (!isRecordId(id)) return Response.json({ error: "Enter a valid booking ID." }, { status: 400 });

  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, ["startUtc"])) {
    return Response.json({ error: "Choose a time." }, { status: 400 });
  }
  const startUtc = parseUtcStart(body.startUtc);
  if (!startUtc) return Response.json({ error: "Choose a time." }, { status: 400 });

  const hostId = await managedHost(session.user.id, id);
  if (hostId instanceof Response) return hostId;

  try {
    const updated = await rescheduleBookingAsHost({ hostId, by: hostId === session.user.id ? undefined : session.user.name, bookingId: id, startUtc });
    return Response.json({ ...updated, startUtc: startUtc.toISOString() });
  } catch (error) {
    return bookingActionErrorResponse(error);
  }
}
