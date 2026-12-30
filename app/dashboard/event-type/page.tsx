import { asc, desc, eq } from "drizzle-orm";

import { EventTypes } from "../../components/forms/event-types";
import { WorkspaceHeader } from "../../components/workspace-header";
import { getDb } from "../../../server/db";
import { requireHost } from "../../../server/host-page";
import { ensureSchedulingDefaults, getQuestions } from "../../../server/scheduling";
import { eventType } from "../../../server/schema";

export const dynamic = "force-dynamic";
export const metadata = { title: "Event types" };

export default async function EventTypesPage() {
  const host = await requireHost();
  await ensureSchedulingDefaults(host.id);
  const [events, questions] = await Promise.all([
    getDb().select().from(eventType).where(eq(eventType.userId, host.id)).orderBy(desc(eventType.isDefault), asc(eventType.createdAt), asc(eventType.id)),
    getQuestions(host.id),
  ]);
  return <>
    <WorkspaceHeader user={host} />
    <EventTypes username={host.username} origin={new URL(process.env.DAYMARK_APP_URL!).origin}
      events={events.map(({ id, name, description, durationMinutes, location, slug, active, isDefault, updatedAt }) => ({ id, name, description, durationMinutes, location, slug, active, isDefault, updatedAt: updatedAt.toISOString() }))}
      questions={questions.map(({ id, label, questionType, options, required }) => ({ id, label, questionType, options, required }))} />
  </>;
}
