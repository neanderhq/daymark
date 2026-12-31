import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { getDb } from "./db";
import { eventType, hoursSet } from "./schema";

/** Somebody's hours with a name, each with the event types that use it. */
export async function hoursSets(userId: string) {
  const [sets, events] = await Promise.all([
    getDb().select().from(hoursSet).where(eq(hoursSet.userId, userId)).orderBy(asc(sql`lower(${hoursSet.name})`)),
    getDb().select({ name: eventType.name, set: eventType.hoursSetId }).from(eventType).where(and(eq(eventType.userId, userId), isNull(eventType.deletedAt))).orderBy(asc(eventType.name)),
  ]);
  return sets.map(({ id, name, ranges, days }) => ({ id, name, ranges, days, used: events.filter(event => event.set === id).map(event => event.name) }));
}
