import { asc, eq } from "drizzle-orm";

import { getAuth } from "../../../server/auth";
import { getDb } from "../../../server/db";
import {
  hasOnlyKeys,
  changedElsewhereMessage,
  invalidAvailabilityDetailsMessage,
  readJsonBody,
  validateAvailabilityInput,
} from "../../../server/scheduling";
import { availabilityRange, user } from "../../../server/schema";

export async function PUT(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to update your availability." }, { status: 401 });

  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, ["ranges", "before"])) {
    return Response.json({ error: invalidAvailabilityDetailsMessage }, { status: 400 });
  }
  const validatedRanges = validateAvailabilityInput(body);
  if (!validatedRanges.ok) return Response.json({ error: validatedRanges.error }, { status: 400 });

  // Pages opened before an update do not send what they were loaded with.
  const before = body.before === undefined ? undefined : validateAvailabilityInput({ ranges: body.before });

  const ranges = await getDb().transaction(async (transaction) => {
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, session.user.id)).for("no key update");
    if (before) {
      const saved = await transaction.select({ weekday: availabilityRange.weekday, startMinute: availabilityRange.startMinute, endMinute: availabilityRange.endMinute })
        .from(availabilityRange).where(eq(availabilityRange.userId, session.user.id)).orderBy(asc(availabilityRange.weekday), asc(availabilityRange.startMinute));
      if (JSON.stringify(saved) !== JSON.stringify(before.ok ? before.value : [])) return null;
    }
    await transaction.delete(availabilityRange).where(eq(availabilityRange.userId, session.user.id));
    return transaction
      .insert(availabilityRange)
      .values(validatedRanges.value.map((range) => ({ id: crypto.randomUUID(), userId: session.user.id, ...range })))
      .returning();
  });

  if (!ranges) return Response.json({ error: changedElsewhereMessage }, { status: 409 });
  return Response.json({ ranges });
}
