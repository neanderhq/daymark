import { and, eq, isNull } from "drizzle-orm";

import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { invalidSlugMessage, isReservedUsername, normalizeSlug, reservedUsernameMessage } from "../../../../server/profile-validation";
import { changeUsername, isRetiredDemoEvent, UsernameTakenError } from "../../../../server/public-usernames";
import { hasOnlyKeys, isUniqueViolation, readJsonBody } from "../../../../server/scheduling";
import { eventType, user } from "../../../../server/schema";

/** The host's name in the address of all their booking pages. */
export async function PUT(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to change your link." }, { status: 401 });
  const body = await readJsonBody(request);
  const username = body && hasOnlyKeys(body, ["username"]) ? normalizeSlug(body.username) : null;
  if (username === null || isReservedUsername(username)) return Response.json({ error: username === null ? invalidSlugMessage : reservedUsernameMessage }, { status: 400 });
  const hostId = session.user.id, taken = () => Response.json({ error: "Somebody else already uses this name. Choose another one." }, { status: 409 });
  try {
    return await getDb().transaction(async transaction => {
      const [owner] = await transaction.select({ username: user.username }).from(user).where(eq(user.id, hostId)).for("no key update");
      if (!owner) return Response.json({ error: "Sign in to change your link." }, { status: 401 });
      const pages = await transaction.select({ slug: eventType.slug }).from(eventType).where(and(eq(eventType.userId, hostId), isNull(eventType.deletedAt)));
      if (pages.some(page => isRetiredDemoEvent(username, page.slug, hostId))) return taken();
      if (username !== owner.username) await changeUsername(transaction, hostId, owner.username, username);
      return Response.json({ username });
    });
  } catch (error) {
    if (error instanceof UsernameTakenError || isUniqueViolation(error, "user_username_unique")) return taken();
    throw error;
  }
}
