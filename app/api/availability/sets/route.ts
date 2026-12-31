import { asc, eq } from "drizzle-orm";

import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { ensureAvailabilityDefaults, hasOnlyKeys, hoursNameTaken, invalidHoursName, isUniqueViolation, maxHoursSets, normalizeHoursName, readJsonBody } from "../../../../server/scheduling";
import { availabilityRange, hoursSet, user } from "../../../../server/schema";

/** New hours with a name. They start like the usual ones. */
export async function POST(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to update your availability." }, { status: 401 });
  const body = await readJsonBody(request), name = normalizeHoursName(body?.name), userId = session.user.id;
  if (!body || !hasOnlyKeys(body, ["name"]) || !name) return invalidHoursName();
  await ensureAvailabilityDefaults(userId);
  try {
    return await getDb().transaction(async (transaction) => {
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("no key update");
      const sets = await transaction.select({ id: hoursSet.id }).from(hoursSet).where(eq(hoursSet.userId, userId));
      if (sets.length >= maxHoursSets) return Response.json({ error: `You can have up to ${maxHoursSets} sets of hours.` }, { status: 400 });
      const ranges = await transaction.select({ weekday: availabilityRange.weekday, startMinute: availabilityRange.startMinute, endMinute: availabilityRange.endMinute })
        .from(availabilityRange).where(eq(availabilityRange.userId, userId)).orderBy(asc(availabilityRange.weekday), asc(availabilityRange.startMinute));
      const [set] = await transaction.insert(hoursSet).values({ id: crypto.randomUUID(), userId, name, ranges }).returning({ id: hoursSet.id });
      return Response.json(set, { status: 201 });
    });
  } catch (error) {
    if (isUniqueViolation(error, "hours_set_userId_name_unique")) return hoursNameTaken();
    throw error;
  }
}
