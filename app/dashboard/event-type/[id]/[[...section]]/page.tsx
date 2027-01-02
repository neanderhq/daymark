import { and, asc, eq, isNull } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";

import { PageHeading } from "../../../../components/app-shell";
import { EventFrame, EventHours, EventLimits, EventQuestions, EventReminders, type EventSection } from "../../../../components/forms/event-page";
import { EventDetails } from "../../../../components/forms/event-types";
import { EmptyState } from "../../../../components/ui";
import { WorkspaceHeader } from "../../../../components/workspace-header";
import { bookingEmailConfigured } from "../../../../../server/booking-email";
import { reminderConfigured } from "../../../../../server/booking-reminders";
import { getDb } from "../../../../../server/db";
import { placesToCheck } from "../../../../../server/handover";
import { requireHost } from "../../../../../server/host-page";
import { hoursSets } from "../../../../../server/hours";
import { availabilityRange, eventType } from "../../../../../server/schema";
import { colleagues } from "../../../../../server/sharing";
import { getAvailabilityRules } from "../../../../../server/slots";

export const dynamic = "force-dynamic";
export const metadata = { title: "Event type" };

const sections: EventSection[] = ["details", "hours", "limits", "questions", "reminders"];

export default async function EventTypePage({ params }: { params: Promise<{ id: string; section?: string[] }> }) {
  const host = await requireHost(), { id, section: [section = "details", more] = [] } = await params, open = sections.find(name => name === section);
  if (!open || more) notFound();
  const events = await getDb().select().from(eventType).where(and(eq(eventType.userId, host.id), isNull(eventType.deletedAt))).orderBy(asc(eventType.name));
  const event = events.find(own => own.id === id);
  if (!event) return <>
    <WorkspaceHeader user={host} record="Not found" />
    <PageHeading title="Event type not found" />
    <div data-panel="" data-record-page=""><EmptyState title="There is no such event type" description="It was deleted, or it belongs to somebody else."><Link data-link="" href="/dashboard/event-type">See all event types</Link></EmptyState></div>
  </>;
  const origin = new URL(process.env.DAYMARK_APP_URL!), savedAt = event.updatedAt.toISOString();
  const usualHours = () => getDb().select({ weekday: availabilityRange.weekday, startMinute: availabilityRange.startMinute, endMinute: availabilityRange.endMinute })
    .from(availabilityRange).where(eq(availabilityRange.userId, host.id)).orderBy(asc(availabilityRange.weekday), asc(availabilityRange.startMinute));
  return <>
    <WorkspaceHeader user={host} record={event.name} />
    <EventFrame id={id} name={event.name} active={event.active} section={open} link={event.active && host.username ? `${origin.origin}/${host.username}/${event.slug}` : ""}>
      {open === "details" && <EventDetails address={`${origin.host}/${host.username ?? "your-name"}`} canSendEmail={bookingEmailConfigured()} together={(await colleagues(host.workspace.id, host.id)).length > 0}
        event={{ id, name: event.name, description: event.description, durationMinutes: event.durationMinutes, location: event.location, slug: event.slug, active: event.active, requireEmailCode: event.requireEmailCode, bringsOthers: event.bringsOthers, team: event.team, isDefault: event.isDefault, updatedAt: savedAt, from: (await placesToCheck(host.id)).get(id) ?? null, meetings: 0 }} />}
      {open === "hours" && <EventHours id={id} savedAt={savedAt} chosen={event.hoursSetId} usual={await usualHours()} sets={(await hoursSets(host.id)).map(({ id, name, ranges }) => ({ id, name, ranges }))} />}
      {open === "limits" && <EventLimits id={id} savedAt={savedAt} saved={event.limits} usual={await getAvailabilityRules(host.id)} />}
      {open === "questions" && <EventQuestions id={id} savedAt={savedAt} saved={event.questions} others={events.filter(other => other.id !== id && other.questions.length).map(({ id, name, questions }) => ({ id, name, questions }))} />}
      {open === "reminders" && <EventReminders id={id} savedAt={savedAt} saved={event.reminders} canSendEmail={bookingEmailConfigured() && reminderConfigured()} hostWants={host.reminderEmails} />}
    </EventFrame>
  </>;
}
