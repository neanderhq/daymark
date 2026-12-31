import { and, asc, count, desc, eq, gt, isNull } from "drizzle-orm";

import { EventTypes } from "../../components/forms/event-types";
import { WorkspaceHeader } from "../../components/workspace-header";
import { bookingEmailConfigured } from "../../../server/booking-email";
import { getDb } from "../../../server/db";
import { requireHost } from "../../../server/host-page";
import { ensureSchedulingDefaults, getQuestions } from "../../../server/scheduling";
import { booking, eventType } from "../../../server/schema";

export const dynamic = "force-dynamic";
export const metadata = { title: "Event types" };

export default async function EventTypesPage() {
  const host = await requireHost();
  await ensureSchedulingDefaults(host.id);
  const [events, questions, coming] = await Promise.all([
    getDb().select().from(eventType).where(and(eq(eventType.userId, host.id), isNull(eventType.deletedAt))).orderBy(desc(eventType.isDefault), asc(eventType.createdAt), asc(eventType.id)),
    getQuestions(host.id),
    getDb().select({ id: booking.eventTypeId, meetings: count() }).from(booking)
      .where(and(eq(booking.hostId, host.id), eq(booking.status, "active"), gt(booking.startUtc, new Date()), isNull(booking.pollId))).groupBy(booking.eventTypeId),
  ]);
  return <>
    <WorkspaceHeader user={host} />
    <EventTypes canSendEmail={bookingEmailConfigured()} username={host.username} origin={new URL(process.env.DAYMARK_APP_URL!).origin}
      events={events.map(({ id, name, description, durationMinutes, location, slug, active, requireEmailCode, isDefault, updatedAt }) => ({ id, name, description, durationMinutes, location, slug, active, requireEmailCode, isDefault, updatedAt: updatedAt.toISOString(), meetings: coming.find(row => row.id === id)?.meetings ?? 0 }))}
      questions={questions.map(({ id, label, questionType, options, required }) => ({ id, label, questionType, options, required }))} />
  </>;
}
