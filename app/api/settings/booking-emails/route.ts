import { eq } from "drizzle-orm";
import { getAuth } from "../../../../server/auth";
import { bookingEmailConfigured, retryBookingEmails } from "../../../../server/booking-email";
import { getDb } from "../../../../server/db";
import { user } from "../../../../server/schema";

export async function PATCH(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to change your emails." }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (typeof body?.bookingEmails !== "boolean") return Response.json({ error: "Choose on or off." }, { status: 400 });
  await getDb().update(user).set({ bookingEmails: body.bookingEmails }).where(eq(user.id, session.user.id));
  return Response.json({ bookingEmails: body.bookingEmails });
}

export async function POST(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to retry booking emails." }, { status: 401 });
  if (!bookingEmailConfigured()) return Response.json({ error: "Booking email is not configured." }, { status: 409 });
  return Response.json({ attempted: await retryBookingEmails(session.user.id) });
}
