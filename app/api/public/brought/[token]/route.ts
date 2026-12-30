import { leaveAsBrought } from "../../../../../server/bookings";
import { bookingActionErrorResponse } from "../../../bookings/action-utils";

/** Somebody a guest brought takes themselves off. */
export async function DELETE(_request: Request, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return Response.json({ error: "You are not in this meeting any more." }, { status: 404 });
  try {
    return await leaveAsBrought(token) ? Response.json({ ok: true }) : Response.json({ error: "You are not in this meeting any more." }, { status: 404 });
  } catch (error) {
    return bookingActionErrorResponse(error);
  }
}
