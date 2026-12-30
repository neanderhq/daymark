import { eq } from "drizzle-orm";
import { getAuth } from "../../../server/auth";
import { getDb } from "../../../server/db";
import { normalizeWorkspaceName } from "../../../server/profile-validation";
import { user } from "../../../server/schema";

export async function PATCH(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in required." }, { status: 401 });
  const body = await request.json().catch(() => null) as { name?: unknown } | null;
  const name = normalizeWorkspaceName(body?.name);
  if (!name) return Response.json({ error: "Enter a name of up to 80 characters." }, { status: 400 });
  await getDb().update(user).set({ workspaceName: name }).where(eq(user.id, session.user.id));
  return Response.json({ name });
}
