import { WorkspaceHeader } from "@/app/components/workspace-header";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";

import { BookingLinkManager, type BookingLinkRecord } from "../../components/forms/booking-link-manager";
import { PageHeader } from "../../components/ui";
import { getAuth } from "../../../server/auth";
import { getDb } from "../../../server/db";
import { listBookingLinks } from "../../../server/booking-links";
import { ensureSchedulingDefaults } from "../../../server/scheduling";
import { user } from "../../../server/schema";
import { isIanaTimezone } from "../../../server/timezone";

export const dynamic = "force-dynamic";

export default async function BookingLinksPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/login");

  await ensureSchedulingDefaults(session.user.id);
  const [profile] = await getDb()
    .select({ timezone: user.timezone })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  const timezone = isIanaTimezone(profile?.timezone)
    ? profile.timezone
    : isIanaTimezone(session.user.timezone)
      ? session.user.timezone
      : "UTC";
  const records = await listBookingLinks(session.user.id);
  const initialLinks: BookingLinkRecord[] = records.map((link) => ({
    id: link.id,
    token: link.token,
    kind: link.kind,
    status: link.status,
    createdAt: link.createdAt.toISOString(),
    eventTypeName: link.eventTypeName,
    meetingName: link.meetingName,
    durationMinutes: link.durationMinutes,
    booking: link.booking
      ? {
          ...link.booking,
          startUtc: link.booking.startUtc ?? null,
          endUtc: link.booking.endUtc ?? null,
        }
      : null,
  }));

  return (
    <div className="app-shell">
      <WorkspaceHeader user={{ id: session.user.id, image: session.user.image ?? undefined, name: session.user.name, email: session.user.email }} />
      <div className="dashboard-content scheduling-content">
        <PageHeader eyebrow="Your workspace" title="Links" description="Create one-off meeting links and manage links you have shared." />
        <BookingLinkManager initialLinks={initialLinks} timezone={timezone} />
      </div>
    </div>
  );
}

export const metadata = { title: "Links" };
