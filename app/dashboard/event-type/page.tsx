import { and, asc, count, desc, eq, gt, isNull } from "drizzle-orm";
import { redirect } from "next/navigation";

import { EventTypes } from "../../components/forms/event-types";
import { WorkspaceHeader } from "../../components/workspace-header";
import { bookingEmailConfigured } from "../../../server/booking-email";
import { getDb } from "../../../server/db";
import { placesToCheck } from "../../../server/handover";
import { requireHost } from "../../../server/host-page";
import { ensureSchedulingDefaults } from "../../../server/scheduling";
import { colleagues, teamEventTypes } from "../../../server/sharing";
import { booking, eventType } from "../../../server/schema";

export const dynamic = "force-dynamic";
export const metadata = { title: "Event types" };

export default async function EventTypesPage({ searchParams }: { searchParams: Promise<{ page?: string | string[] }> }) {
  const host = await requireHost(), { page } = await searchParams;
  // Each has a page of its own. Saved addresses still say it like this.
  if (typeof page === "string" && page !== "new") redirect(`/dashboard/event-type/${encodeURIComponent(page)}`);
  await ensureSchedulingDefaults(host.id);
  const [events, coming, team, others, from] = await Promise.all([
    getDb().select().from(eventType).where(and(eq(eventType.userId, host.id), isNull(eventType.deletedAt))).orderBy(desc(eventType.isDefault), asc(eventType.createdAt), asc(eventType.id)),
    getDb().select({ id: booking.eventTypeId, meetings: count() }).from(booking)
      .where(and(eq(booking.hostId, host.id), eq(booking.status, "active"), gt(booking.startUtc, new Date()), isNull(booking.pollId))).groupBy(booking.eventTypeId),
    teamEventTypes(host.workspace.id, host.id), colleagues(host.workspace.id, host.id), placesToCheck(host.id),
  ]);
  return <>
    <WorkspaceHeader user={host} />
    <EventTypes team={team} together={others.length > 0} canSendEmail={bookingEmailConfigured()} username={host.username} origin={new URL(process.env.DAYMARK_APP_URL!).origin}
      events={events.map(({ id, name, description, durationMinutes, location, slug, active, requireEmailCode, bringsOthers, team, isDefault, updatedAt }) => ({ id, name, description, durationMinutes, location, slug, active, requireEmailCode, bringsOthers, team, isDefault, updatedAt: updatedAt.toISOString(), from: from.get(id) ?? null, meetings: coming.find(row => row.id === id)?.meetings ?? 0 }))} />
  </>;
}
