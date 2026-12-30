import { eq } from "drizzle-orm";

import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import {
  changedElsewhereMessage,
  hasOnlyKeys,
  invalidAvailabilityRulesMessage,
  readJsonBody,
  validateAvailabilityRulesInput,
} from "../../../../server/scheduling";
import { getAvailabilityRules } from "../../../../server/slots";
import { availabilityRule, user } from "../../../../server/schema";

const allowedKeys = [
  "bufferBeforeMinutes",
  "bufferAfterMinutes",
  "minimumNoticeHours",
  "bookingHorizonDays",
  "startTimeIncrementMinutes",
  "dailyMeetingLimit",
  "weeklyMeetingLimit",
  "monthlyMeetingLimit",
];

export async function PUT(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to update your availability rules." }, { status: 401 });

  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, [...allowedKeys, "before"])) {
    return Response.json({ error: invalidAvailabilityRulesMessage }, { status: 400 });
  }
  const validated = validateAvailabilityRulesInput(body);
  if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });

  // Pages opened before an update do not send what they were loaded with.
  const before = body.before && typeof body.before === "object" ? validateAvailabilityRulesInput(body.before as Record<string, unknown>) : undefined;

  const saved = await getDb().transaction(async (transaction) => {
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, session.user.id)).for("no key update");
    if (before) {
      const now = validateAvailabilityRulesInput(await getAvailabilityRules(session.user.id, transaction));
      if (JSON.stringify(now) !== JSON.stringify(before)) return null;
    }
    const [row] = await transaction
      .insert(availabilityRule)
      .values({ id: crypto.randomUUID(), userId: session.user.id, ...validated.value })
      .onConflictDoUpdate({
        target: availabilityRule.userId,
        set: { ...validated.value, updatedAt: new Date() },
      })
      .returning();
    return row;
  });

  if (!saved) return Response.json({ error: changedElsewhereMessage }, { status: 409 });
  return Response.json(saved);
}
