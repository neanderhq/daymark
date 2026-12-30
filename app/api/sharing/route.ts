import { getAuth } from "../../../server/auth";
import { hasOnlyKeys, readJsonBody } from "../../../server/scheduling";
import { isShareLevel, shareBookings, stopSharing } from "../../../server/sharing";

const signIn = () => Response.json({ error: "Sign in to share your bookings." }, { status: 401 });

/** Lets a colleague open your bookings, or changes what they may do. */
export async function PUT(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, ["to", "level"]) || typeof body.to !== "string" || !body.to) return Response.json({ error: "Choose a colleague.", field: "to" }, { status: 400 });
  if (!isShareLevel(body.level)) return Response.json({ error: "Choose what they can do." }, { status: 400 });
  return await shareBookings(session.user, body.to, body.level) ? Response.json({ ok: true })
    : Response.json({ error: "This person isn’t in your workspace.", field: "to" }, { status: 404 });
}

export async function DELETE(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, ["to"]) || typeof body.to !== "string") return Response.json({ error: "Choose a colleague." }, { status: 400 });
  await stopSharing(session.user.id, body.to);
  return Response.json({ ok: true });
}
