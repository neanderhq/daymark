import { eq } from "drizzle-orm";
import { getAuth, requireAdmin } from "../../../../server/auth";
import { bookingEmailConfigured, retryBookingEmails } from "../../../../server/booking-email";
import { getDb } from "../../../../server/db";
import { user } from "../../../../server/schema";

export async function PATCH(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to change your emails." }, { status: 401 });
  const body = await request.json().catch(() => null);
  const chosen = Object.fromEntries((["bookingEmails", "reminderEmails", "teamEmails"] as const).filter(key => typeof body?.[key] === "boolean").map(key => [key, body[key] as boolean]));
  if (!Object.keys(chosen).length) return Response.json({ error: "Choose on or off." }, { status: 400 });
  await getDb().update(user).set(chosen).where(eq(user.id, session.user.id));
  return Response.json(chosen);
}

export async function POST(request: Request) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  if (!bookingEmailConfigured()) return Response.json({ error: "Booking email is not configured." }, { status: 409 });
  return Response.json({ attempted: await retryBookingEmails(admin.workspaceId) });
}
