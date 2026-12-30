import { and, eq } from "drizzle-orm";

import { BookingLinks } from "../../components/forms/booking-links";
import { WorkspaceHeader } from "../../components/workspace-header";
import { listBookingLinks } from "../../../server/booking-links";
import { getDb } from "../../../server/db";
import { requireHost } from "../../../server/host-page";
import { ensureSchedulingDefaults } from "../../../server/scheduling";
import { eventType } from "../../../server/schema";

export const dynamic = "force-dynamic";
export const metadata = { title: "Links" };

export default async function LinksPage() {
  const host = await requireHost();
  await ensureSchedulingDefaults(host.id);
  const [links, [event]] = await Promise.all([
    listBookingLinks(host.id),
    getDb().select({ name: eventType.name }).from(eventType).where(and(eq(eventType.userId, host.id), eq(eventType.isDefault, true))).limit(1),
  ]);
  return <>
    <WorkspaceHeader user={host} />
    <BookingLinks timezone={host.timezone} origin={new URL(process.env.DAYMARK_APP_URL!).origin} event={event?.name ?? "your first event type"} links={links.map(link => ({
      id: link.id, token: link.token, kind: link.kind, status: link.status === "used" ? "used" : "active", times: link.proposedStarts?.length ?? 0, createdAt: link.createdAt.toISOString(),
      title: (link.kind === "event_type" ? link.eventTypeName : link.meetingName) ?? "Meeting",
      booking: link.booking?.startUtc ? { id: link.booking.id, name: link.booking.inviteeName, start: link.booking.startUtc, cancelled: link.booking.status === "cancelled" } : null,
    }))} />
  </>;
}
