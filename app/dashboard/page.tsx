import Link from "next/link";
import { and, asc, count, desc, eq, exists, gt, inArray, isNull, sql } from "drizzle-orm";
import { CalendarCheck, CircleAlert, type LucideIcon, CalendarX, Clock, ChartColumn, Mail, Link2 } from "lucide-react";

import { Button } from "../../components/ui/button";
import { PageHeading, PanelHeading } from "../components/app-shell";
import { CopyButton } from "../components/copy-button";
import { InitialsAvatar } from "../components/initials-avatar";
import { EmptyState } from "../components/ui";
import { WorkspaceHeader } from "../components/workspace-header";
import { bookingEmailConfigured } from "../../server/booking-email";
import { countBookings, listBookings } from "../../server/booking-records";
import { getDb } from "../../server/db";
import { googleCalendarStatus } from "../../server/google-calendar";
import { requireHost } from "../../server/host-page";
import { ensureSchedulingDefaults } from "../../server/scheduling";
import { availabilityRange, booking, bookingEmail, eventType, poll, pollVote } from "../../server/schema";
import { formatSpan, zoneName } from "../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Home" };

type Task = { icon: LucideIcon; title: string; text: string; href: string; action: string };

export default async function HomePage() {
  const host = await requireHost();
  await ensureSchedulingDefaults(host.id);
  const db = getDb(), origin = new URL(process.env.DAYMARK_APP_URL!).origin;
  const [next, upcoming, events, [hours], polls, failed, calendar] = await Promise.all([
    listBookings(host.id, { view: "upcoming" }, 5),
    countBookings(host.id, { view: "upcoming" }),
    db.select({ id: eventType.id, name: eventType.name, slug: eventType.slug, durationMinutes: eventType.durationMinutes, active: eventType.active, requireEmailCode: eventType.requireEmailCode })
      .from(eventType).where(and(eq(eventType.userId, host.id), isNull(eventType.deletedAt))).orderBy(desc(eventType.isDefault), asc(eventType.createdAt)),
    db.select({ total: count() }).from(availabilityRange).where(eq(availabilityRange.userId, host.id)),
    db.select({ id: poll.id, title: poll.title, votes: db.$count(pollVote, eq(pollVote.pollId, poll.id)) }).from(poll)
      .where(and(eq(poll.hostId, host.id), eq(poll.status, "open"), exists(db.select({ id: pollVote.id }).from(pollVote).where(eq(pollVote.pollId, poll.id))))).orderBy(desc(poll.createdAt)).limit(3),
    db.selectDistinct({ id: booking.id, name: booking.inviteeName }).from(booking).innerJoin(bookingEmail, and(eq(bookingEmail.bookingId, booking.id), eq(bookingEmail.revision, sql`(select max(latest.revision) from booking_email latest where latest.booking_id = ${booking.id})`)))
      .where(and(eq(booking.hostId, host.id), eq(booking.status, "active"), gt(booking.startUtc, new Date()), inArray(bookingEmail.status, ["failed", "unknown"]))).limit(3),
    googleCalendarStatus(host.id),
  ]);
  const active = events.filter(event => event.active);
  const tasks: Task[] = [];
  if (!bookingEmailConfigured()) {
    for (const event of active) if (event.requireEmailCode) tasks.push({ icon: Mail, title: `Guests can’t book ${event.name}`, text: "It asks for an email code, and this app can’t send emails.", href: `/dashboard/event-type?page=${event.id}`, action: "Open event type" });
    tasks.push({ icon: Mail, title: "This app can’t send emails yet", text: "Guests can book, but nobody gets an email about it.", href: "/settings/email", action: "See why" });
  }
  if (calendar.reconnect) tasks.push({ icon: CalendarX, title: "Google Calendar is disconnected", text: "Nobody can book until it works again.", href: "/settings/calendar", action: "Reconnect" });
  if (!host.username) tasks.push({ icon: Link2, title: "Choose your name in the link", text: "Your booking pages need it before you can share them.", href: "/settings/profile", action: "Choose name" });
  if (!hours.total) tasks.push({ icon: Clock, title: "You have no open hours", text: "Guests see no free time.", href: "/dashboard/availability", action: "Set hours" });
  for (const item of failed) tasks.push({ icon: CircleAlert, title: `An email about ${item.name} may not have arrived`, text: "The meeting is still booked. Tell them yourself.", href: `/dashboard/bookings/${item.id}`, action: "Open meeting" });
  for (const item of polls) tasks.push({ icon: ChartColumn, title: `${item.votes} ${item.votes === 1 ? "vote" : "votes"} for ${item.title}`, text: "Pick a time and book it.", href: `/dashboard/polls/${item.id}`, action: "See votes" });

  return <>
    <WorkspaceHeader user={host} />
    <PageHeading title={`Hello, ${host.name.split(" ")[0]}`} description={`Times are in ${zoneName(host.timezone)}.`} />
    <div data-stack="">
      {tasks.length > 0 && <section data-panel="" aria-labelledby="attention-title">
        <PanelHeading id="attention-title" title="Needs attention" />
        <ul data-panel-list="">{tasks.map(({ icon: Icon, title, text, href, action }) => <li key={title + href}>
          <span data-row-icon=""><Icon aria-hidden /></span><div data-grow=""><strong>{title}</strong><span>{text}</span></div>
          <Button asChild variant="outline" data-action="secondary"><Link href={href} aria-label={`${action}: ${title}`}>{action}</Link></Button>
        </li>)}</ul>
      </section>}
      <section data-panel="" aria-labelledby="next-title">
        <PanelHeading id="next-title" title="Next meetings">{upcoming > next.length && <Link data-link="" href="/dashboard/bookings">See all {upcoming}</Link>}</PanelHeading>
        {next.length ? <ul data-panel-list="">{next.map(item => <li key={item.id} data-pressable="">
          <InitialsAvatar id={item.guest.email} name={item.guest.name} size="small" />
          <div data-grow=""><Link data-row-open="" href={`/dashboard/bookings?booking=${item.id}`}>{item.guest.name}</Link><span>{item.title}</span></div>
          <time dateTime={item.start}>{formatSpan(new Date(item.start), new Date(item.end), host.timezone)}</time>
        </li>)}</ul> : <EmptyState icon={<CalendarCheck aria-hidden="true" />} title="No upcoming meetings" description="Send somebody one of your links. The meeting shows up here once they book." />}
      </section>
      <section data-panel="" aria-labelledby="links-title">
        <PanelHeading id="links-title" title="Your booking links" description="Send one of them to a guest." />
        {host.username && active.length ? <ul data-panel-list="">{active.slice(0, 5).map(event => { const path = `/${host.username}/${event.slug}`; return <li key={event.id}>
          <div data-grow=""><strong>{event.name}</strong><span>{event.durationMinutes} minutes · <Link data-link="" href={path}>{origin.replace(/^https?:\/\//, "") + path}</Link></span></div>
          <CopyButton value={origin + path} name={event.name} />
        </li>; })}</ul> : <EmptyState icon={<Link2 aria-hidden="true" />} title={host.username ? "Nothing is open for booking" : "No links to share yet"} description={host.username ? "Turn an event type on to share its link." : "Choose your name in the link first."}>
          <Link data-link="" href={host.username ? "/dashboard/event-type" : "/settings/profile"}>{host.username ? "Open event types" : "Open your profile"}</Link></EmptyState>}
      </section>
    </div>
  </>;
}
