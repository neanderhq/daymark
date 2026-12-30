import { and, eq, isNull } from "drizzle-orm";

import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { hasOnlyKeys, invalidEventDetailsMessage, readJsonBody, validateEventLimits, validateQuestions, validateReminders } from "../../../../server/scheduling";
import { eventType, hoursSet, user } from "../../../../server/schema";

const failed = (error: string, status: number, field?: string) => Response.json({ error, field }, { status });

/** The hours, limits, questions or reminders of one event type. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return failed("Sign in to manage your booking pages.", 401);
  const { id } = await params, body = await readJsonBody(request), hostId = session.user.id;
  if (!body || !hasOnlyKeys(body, ["savedAt", "hoursSetId", "limits", "questions", "reminders"]) || typeof body.savedAt !== "string") return failed(invalidEventDetailsMessage, 400);

  return getDb().transaction(async (transaction) => {
    // Bookings wait for this, so none is made by the old rules afterwards.
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, hostId)).for("no key update");
    const mine = and(eq(eventType.id, id), eq(eventType.userId, hostId), isNull(eventType.deletedAt));
    const [event] = await transaction.select({ updatedAt: eventType.updatedAt, questions: eventType.questions }).from(eventType).where(mine).for("update");
    if (!event) return failed("There is no such event type.", 404);
    if (event.updatedAt.toISOString() !== body.savedAt) return failed("This event type was changed somewhere else after you opened it. Reload to see the newest version, then make your change again.", 409, "savedAt");

    const change: Partial<typeof eventType.$inferInsert> = {};
    if (body.hoursSetId !== undefined) {
      if (body.hoursSetId !== null) {
        const [set] = typeof body.hoursSetId === "string" ? await transaction.select({ id: hoursSet.id }).from(hoursSet).where(and(eq(hoursSet.id, body.hoursSetId), eq(hoursSet.userId, hostId))) : [];
        if (!set) return failed("These hours are gone. Reload the page and choose others.", 404);
      }
      change.hoursSetId = body.hoursSetId as string | null;
    }
    if (body.limits !== undefined) {
      const limits = validateEventLimits(body.limits);
      if (!limits.ok) return failed(limits.error, 400);
      change.limits = limits.value;
    }
    if (body.questions !== undefined) {
      const questions = validateQuestions(body.questions, event.questions);
      if (!questions.ok) return failed(questions.error, 400, questions.field);
      change.questions = questions.value;
    }
    if (body.reminders !== undefined) {
      const reminders = validateReminders(body.reminders);
      if (!reminders.ok) return failed(reminders.error, 400);
      change.reminders = reminders.value;
    }
    const [saved] = await transaction.update(eventType).set({ ...change, updatedAt: new Date() }).where(mine).returning({ updatedAt: eventType.updatedAt, questions: eventType.questions });
    return Response.json({ savedAt: saved.updatedAt.toISOString(), questions: saved.questions });
  });
}
