import { getAuth } from "../../../../server/auth";
import { InvitationError, moveTo } from "../../../../server/invitations";
import { hasOnlyKeys, readJsonBody } from "../../../../server/scheduling";

/** For somebody who has an account and is signed in. Opening the link changes nothing: they have to say yes. */
export async function POST(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to join." }, { status: 401 });
  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, ["token"])) return Response.json({ error: "This invitation no longer works." }, { status: 400 });
  try {
    await moveTo(body.token, session.user.id);
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof InvitationError) return Response.json({ error: error.message, code: error.code }, { status: 409 });
    throw error;
  }
}
