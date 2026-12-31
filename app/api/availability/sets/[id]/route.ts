import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";

import { getAuth } from "../../../../../server/auth";
import { getDb, type DbTransaction } from "../../../../../server/db";
import {
  changedElsewhereMessage, hasOnlyKeys, hoursNameTaken, invalidAvailabilityDetailsMessage, invalidHoursName, isUniqueViolation, maxAvailabilityOverrides, normalizeHoursName,
  readJsonBody, validateAvailabilityInput, validateAvailabilityOverrideInput,
} from "../../../../../server/scheduling";
import { eventType, hoursSet, user } from "../../../../../server/schema";

type Context = { params: Promise<{ id: string }> };
type Row = typeof hoursSet.$inferSelect;
const failed = (error: string, status: number) => Response.json({ error }, { status });

async function change(request: Request, { params }: Context, run: (transaction: DbTransaction, set: Row) => Promise<Response>) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return failed("Sign in to update your availability.", 401);
  const { id } = await params;
  try {
    return await getDb().transaction(async (transaction) => {
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, session.user.id)).for("no key update");
      const [set] = await transaction.select().from(hoursSet).where(and(eq(hoursSet.id, id), eq(hoursSet.userId, session.user.id)));
      return set ? run(transaction, set) : failed("There are no such hours.", 404);
    });
  } catch (error) {
    if (isUniqueViolation(error, "hours_set_userId_name_unique")) return hoursNameTaken();
    throw error;
  }
}

/** One thing at a time: the name, the week, or one date. A date without hours goes back to its weekday. */
export async function PATCH(request: Request, context: Context) {
  const body = await readJsonBody(request);
  return change(request, context, async (transaction, set) => {
    if (!body || !hasOnlyKeys(body, ["name", "ranges", "before", "date", "hours"])) return failed(invalidAvailabilityDetailsMessage, 400);
    const next: Partial<Row> = {};
    if (body.name !== undefined) {
      const name = normalizeHoursName(body.name);
      if (!name) return invalidHoursName();
      next.name = name;
    } else if (body.ranges !== undefined) {
      const ranges = validateAvailabilityInput({ ranges: body.ranges }), before = validateAvailabilityInput({ ranges: body.before });
      if (!ranges.ok) return failed(ranges.error, 400);
      const same = (one: Row["ranges"]) => one.map(({ weekday, startMinute, endMinute }) => `${weekday} ${startMinute} ${endMinute}`).sort().join();
      if (!before.ok || same(before.value) !== same(set.ranges)) return failed(changedElsewhereMessage, 409);
      next.ranges = ranges.value;
    } else {
      const others = set.days.filter(({ date }) => date !== body.date);
      if (body.hours === null) next.days = others;
      else {
        const day = validateAvailabilityOverrideInput({ date: body.date, unavailable: false, ranges: body.hours });
        if (!day.ok) return failed(day.error, 400);
        if (others.length >= maxAvailabilityOverrides) return failed(`You can save up to ${maxAvailabilityOverrides} days.`, 400);
        next.days = [...others, { date: day.value.date, ranges: day.value.ranges }].sort((left, right) => left.date.localeCompare(right.date));
      }
    }
    await transaction.update(hoursSet).set(next).where(eq(hoursSet.id, set.id));
    return Response.json({ ok: true });
  });
}

export function DELETE(request: Request, context: Context) {
  return change(request, context, async (transaction, set) => {
    const uses = eq(eventType.hoursSetId, set.id);
    const used = await transaction.select({ name: eventType.name }).from(eventType).where(and(uses, isNull(eventType.deletedAt))).orderBy(asc(eventType.name));
    if (used.length) return failed(`${set.name} is still used by ${used.map(({ name }) => name).join(", ")}. Choose other hours there first.`, 409);
    // Meetings of a deleted event type can still be moved, from now on inside the usual hours.
    await transaction.update(eventType).set({ hoursSetId: null }).where(and(uses, isNotNull(eventType.deletedAt)));
    await transaction.delete(hoursSet).where(eq(hoursSet.id, set.id));
    return Response.json({ ok: true });
  });
}
