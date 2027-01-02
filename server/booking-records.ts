import { and, asc, count, desc, eq, exists, gt, ilike, inArray, isNull, lt, lte, ne, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { getDb } from "./db";
import { reminderTimes } from "./booking-reminders";
import { meetingFields, meetingLocation, meetingTitle } from "./meeting-details";
import { booking, bookingAnswer, bookingAttendee, bookingEmail, bookingLink, eventType, meetingReminder, poll } from "./schema";

export type BookingView = "upcoming" | "past" | "cancelled";
export type BookingRecord = Awaited<ReturnType<typeof listBookings>>[number];

type Filter = { view?: BookingView; search?: string; meetings?: string[]; id?: string; guest?: string };

const like = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
const attends = (condition: SQL | undefined) => exists(getDb().select({ id: bookingAttendee.id }).from(bookingAttendee)
  .where(and(eq(bookingAttendee.bookingId, booking.id), condition)));

function matching(hostId: string, { view, search, meetings, id, guest }: Filter) {
  const now = new Date(), term = search?.trim() ? like(search.trim().slice(0, 100)) : null;
  const events = meetings?.filter(value => value !== "links" && value !== "polls") ?? [];
  return and(
    eq(booking.hostId, hostId),
    id ? eq(booking.id, id) : undefined,
    guest ? or(eq(booking.inviteeEmail, guest), attends(eq(bookingAttendee.email, guest))) : undefined,
    view === "cancelled" ? eq(booking.status, "cancelled") : view ? and(eq(booking.status, "active"), view === "upcoming" ? gt(booking.endUtc, now) : lte(booking.endUtc, now)) : undefined,
    term ? or(ilike(booking.inviteeName, term), ilike(booking.inviteeEmail, term), ilike(eventType.name, term), ilike(bookingLink.meetingName, term), ilike(poll.title, term),
      attends(or(ilike(bookingAttendee.name, term), ilike(bookingAttendee.email, term)))) : undefined,
    meetings?.length ? or(
      events.length ? and(inArray(booking.eventTypeId, events), isNull(booking.pollId), or(isNull(bookingLink.kind), eq(bookingLink.kind, "event_type"))) : undefined,
      meetings.includes("links") ? eq(bookingLink.kind, "one_off") : undefined,
      meetings.includes("polls") ? eq(poll.hostId, hostId) : undefined,
    ) : undefined,
  );
}

export async function countBookings(hostId: string, filter: Filter) {
  const [row] = await getDb().select({ total: count() }).from(booking)
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(poll, eq(booking.pollId, poll.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .where(matching(hostId, filter));
  return row.total;
}

/** Whole bookings, so one opens at once wherever it is listed. */
export async function listBookings(hostId: string, filter: Filter, limit: number, offset = 0) {
  const rows = await getDb().select({
    id: booking.id, pollId: booking.pollId, startUtc: booking.startUtc, endUtc: booking.endUtc, status: booking.status,
    cancellationActor: booking.cancellationActor, cancellationReason: booking.cancellationReason, rescheduleHistory: booking.rescheduleHistory,
    inviteeName: booking.inviteeName, inviteeEmail: booking.inviteeEmail, inviteeTimezone: booking.inviteeTimezone,
    linkKind: bookingLink.kind, linkDescription: bookingLink.description, eventSlug: eventType.slug, limits: eventType.limits, reminders: booking.reminders, remindersOff: booking.remindersOff, ...meetingFields,
  }).from(booking)
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(poll, eq(booking.pollId, poll.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .where(matching(hostId, filter))
    .orderBy(filter.view === "upcoming" ? asc(booking.startUtc) : desc(booking.startUtc), asc(booking.id))
    .limit(limit).offset(offset);
  if (!rows.length) return [];

  const ids = rows.map(row => row.id);
  const now = Date.now(), ahead = rows.filter(row => row.status === "active" && row.startUtc.getTime() > now).map(row => row.id), other = alias(booking, "other");
  const [answers, attendees, emails, reminders, clashes] = await Promise.all([
    getDb().select({ bookingId: bookingAnswer.bookingId, question: bookingAnswer.questionLabel, answer: bookingAnswer.answer })
      .from(bookingAnswer).where(inArray(bookingAnswer.bookingId, ids)).orderBy(asc(bookingAnswer.position)),
    getDb().select({ bookingId: bookingAttendee.bookingId, name: bookingAttendee.name, email: bookingAttendee.email, token: bookingAttendee.token })
      .from(bookingAttendee).where(inArray(bookingAttendee.bookingId, ids)).orderBy(asc(bookingAttendee.position)),
    getDb().select({ bookingId: bookingEmail.bookingId, audience: bookingEmail.audience, recipient: bookingEmail.recipient, status: bookingEmail.status, revision: bookingEmail.revision, kind: bookingEmail.kind })
      .from(bookingEmail).where(inArray(bookingEmail.bookingId, ids)).orderBy(desc(bookingEmail.revision), asc(bookingEmail.recipient)),
    getDb().select().from(meetingReminder).where(inArray(meetingReminder.bookingId, ids)).orderBy(desc(meetingReminder.minutes)),
    // Only a handover puts two meetings at the same time.
    ahead.length ? getDb().select({ bookingId: other.id, id: booking.id, guest: booking.inviteeName, startUtc: booking.startUtc, endUtc: booking.endUtc, ...meetingFields }).from(other)
      .innerJoin(booking, and(eq(booking.hostId, other.hostId), eq(booking.status, "active"), ne(booking.id, other.id), lt(booking.startUtc, other.endUtc), gt(booking.endUtc, other.startUtc)))
      .leftJoin(eventType, eq(booking.eventTypeId, eventType.id)).leftJoin(poll, eq(booking.pollId, poll.id)).leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
      .where(inArray(other.id, ahead)).orderBy(asc(booking.startUtc)) : [],
  ]);
  return rows.map(({ startUtc, endUtc, rescheduleHistory, linkKind, linkDescription, ...row }) => {
    const sent = emails.filter(item => item.bookingId === row.id);
    return {
      id: row.id, start: startUtc.toISOString(), end: endUtc.toISOString(),
      state: (row.status === "cancelled" ? "cancelled" : endUtc.getTime() <= now ? "past" : startUtc.getTime() <= now ? "now" : "upcoming") as "cancelled" | "past" | "now" | "upcoming",
      title: meetingTitle(row), place: meetingLocation(row), description: linkKind === "one_off" ? linkDescription : null,
      source: row.pollId ? "poll" as const : linkKind === "one_off" ? "one-off" as const : "event" as const,
      eventSlug: row.eventSlug, /** Only when its event type has its own. */ horizonDays: row.limits?.bookingHorizonDays ?? null,
      /** Nobody in the meeting did it when a host left. The reason says so. */
      cancelledBy: sent[0]?.kind === "left" ? null : row.cancellationActor, reason: row.cancellationReason,
      earlier: rescheduleHistory.map(item => item.startUtc),
      clashes: clashes.filter(item => item.bookingId === row.id).map(item => ({ id: item.id, title: meetingTitle(item), guest: item.guest, start: item.startUtc.toISOString(), end: item.endUtc.toISOString() })),
      guest: { name: row.inviteeName, email: row.inviteeEmail, timezone: row.inviteeTimezone },
      attendees: attendees.filter(item => item.bookingId === row.id && item.email !== row.inviteeEmail).map(({ name, email }) => ({ name, email })),
      /** Whether the guest added them. The addresses are all the app knows. */
      brought: attendees.some(item => item.bookingId === row.id && item.token),
      answers: answers.filter(item => item.bookingId === row.id).map(({ question, answer }) => ({ question, answer })),
      emails: sent.filter(item => item.revision === sent[0].revision && (item.audience !== "brought" || attendees.some(person => person.bookingId === row.id && person.email === item.recipient))).map(({ audience, recipient, status }) => ({ audience, recipient, status })),
      remindersOff: row.remindersOff,
      reminders: reminders.filter(item => item.bookingId === row.id).map(({ minutes, status, scheduledFor, claimedAt, deliveries, retryAt }) => ({
        minutes, status, at: scheduledFor.toISOString(), sent: claimedAt?.toISOString() ?? null, deliveries, retryAt: retryAt?.toISOString() ?? null, host: reminderTimes(row.reminders).some(time => time.minutes === minutes && time.host),
      })),
    };
  });
}
