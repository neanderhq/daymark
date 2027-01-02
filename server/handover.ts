import { and, count, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, not, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { emailHtml, emailText, meetingTime } from "../lambda/email-layout.mjs";
import { bookingEmailConfigured, deliverBookingEmails, queueBookingEmails, sendSecurityEmail } from "./booking-email";
import { reconcileSavedBookingReminder } from "./booking-reminders";
import { getDb, type DbTransaction } from "./db";
import { endSharing } from "./sharing";
import { meetingFields, meetingTitle } from "./meeting-details";
import { availabilityOverride, availabilityRange, availabilityRule, blockedTime, booking, bookingLink, contact, eventType,
  googleCalendarConnection, googleCalendarRequest, handedPage, poll, session, user, workspace, type Role } from "./schema";

export class PeopleError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}

/** Everybody gets a paused page to start with. Untouched, it is nobody's work. */
const untouched = and(eq(eventType.isDefault, true), eq(eventType.active, false), eq(eventType.createdAt, eventType.updatedAt),
  notExists(sql`(select 1 from ${booking} where ${booking.eventTypeId} = ${eventType.id})`),
  notExists(sql`(select 1 from ${bookingLink} where ${bookingLink.eventTypeId} = ${eventType.id})`))!;
const real = and(isNull(eventType.deletedAt), not(untouched))!;
const coming = (hostId: string) => and(eq(booking.hostId, hostId), eq(booking.status, "active"), gt(booking.startUtc, new Date()))!;

export function listPeople(workspaceId: string) {
  return getDb().select({
    id: user.id, name: user.name, email: user.email, role: user.role, deactivatedAt: user.deactivatedAt, pages: count(eventType.id),
  }).from(user).leftJoin(eventType, and(eq(eventType.userId, user.id), real)).where(eq(user.workspaceId, workspaceId))
    .groupBy(user.id).orderBy(sql`${user.deactivatedAt} is not null`, sql`lower(${user.name})`, user.id);
}

type Executor = Pick<DbTransaction, "select">;
async function colleague(database: Executor, workspaceId: string, id: string) {
  const [person] = await database.select({ id: user.id, name: user.name, email: user.email, role: user.role, timezone: user.timezone, deactivatedAt: user.deactivatedAt, teamEmails: user.teamEmails, emailUnconfirmed: user.emailUnconfirmed })
    .from(user).where(and(eq(user.id, id), eq(user.workspaceId, workspaceId))).limit(1);
  if (!person) throw new PeopleError("This person isn’t in your workspace.", 404);
  return person;
}

/** One change of the people at a time, so two admins can't remove each other in the same moment. */
const lockPeople = (transaction: DbTransaction, workspaceId: string) =>
  transaction.select({ id: workspace.id }).from(workspace).where(eq(workspace.id, workspaceId)).for("update");

async function keepAnAdmin(database: Executor, workspaceId: string, id: string) {
  const [others] = await database.select({ total: count() }).from(user)
    .where(and(eq(user.workspaceId, workspaceId), eq(user.role, "admin"), isNull(user.deactivatedAt), not(eq(user.id, id))));
  if (!others.total) throw new PeopleError("This is the last admin. Make somebody else an admin first.");
}

export function changeRole(workspaceId: string, id: string, role: Role) {
  return getDb().transaction(async (transaction) => {
    await lockPeople(transaction, workspaceId);
    const person = await colleague(transaction, workspaceId, id);
    if (person.deactivatedAt) throw new PeopleError("This person is deactivated.");
    if (person.role === "admin" && role !== "admin") await keepAnAdmin(transaction, workspaceId, id);
    await transaction.update(user).set({ role }).where(eq(user.id, id));
  });
}

/** Meetings of a host at the same time as another meeting they have. */
const clashing = (database: Executor, hostId: string, other: string) => {
  const own = alias(booking, "own");
  return and(coming(hostId), exists(database.select({ one: sql`1` }).from(own)
    .where(and(eq(own.hostId, other), eq(own.status, "active"), not(eq(own.id, booking.id)), lt(own.startUtc, booking.endUtc), gt(own.endUtc, booking.startUtc)))))!;
};

/** What somebody leaves behind, in numbers only. The meetings themselves stay private until they are handed over. */
export async function leaving(workspaceId: string, id: string, to?: string) {
  const database = getDb(), person = await colleague(database, workspaceId, id);
  await keepAnAdmin(database, workspaceId, id);
  const [[pages], [meetings], [polls]] = await Promise.all([
    database.select({ total: count() }).from(eventType).where(and(eq(eventType.userId, id), real)),
    database.select({ total: count() }).from(booking).where(coming(id)),
    database.select({ total: count() }).from(poll).where(and(eq(poll.hostId, id), eq(poll.status, "open"))),
  ]);
  const work = { name: person.name, pages: pages.total, meetings: meetings.total, polls: polls.total, clashes: 0, hours: true };
  if (!to || to === id) return work;
  await colleague(database, workspaceId, to);
  const [clashes] = await database.select({ total: count() }).from(booking).where(clashing(database, id, to));
  const [hours] = await database.select({ id: availabilityRange.id }).from(availabilityRange).where(eq(availabilityRange.userId, to)).limit(1);
  return { ...work, hours: !!hours, clashes: clashes.total };
}

/** Event types somebody took over with a place in them, as long as they were not saved since. */
export async function placesToCheck(hostId: string) {
  const rows = await getDb().select({ id: eventType.id, from: user.name }).from(handedPage)
    .innerJoin(eventType, eq(eventType.id, handedPage.eventTypeId)).innerJoin(user, eq(user.id, handedPage.userId))
    .where(and(eq(eventType.userId, hostId), isNull(eventType.deletedAt), isNotNull(eventType.location), gte(user.deactivatedAt, eventType.updatedAt)));
  return new Map(rows.map(({ id, from }) => [id, from]));
}

/** Moves everything that belongs to somebody's meetings. An event type keeps its limits and questions, and from now on uses the colleague's usual hours. */
async function moveWork(transaction: DbTransaction, from: string, to: string) {
  const taken = new Set((await transaction.select({ slug: eventType.slug }).from(eventType).where(and(eq(eventType.userId, to), isNull(eventType.deletedAt))))
    .concat(await transaction.select({ slug: handedPage.slug }).from(handedPage).where(eq(handedPage.userId, to))).map(({ slug }) => slug));
  const [first] = await transaction.select({ id: eventType.id }).from(eventType).where(and(eq(eventType.userId, to), eq(eventType.isDefault, true))).limit(1);
  const pages = await transaction.select({ id: eventType.id, slug: eventType.slug, isDefault: eventType.isDefault, deletedAt: eventType.deletedAt })
    .from(eventType).where(and(eq(eventType.userId, from), not(untouched))).orderBy(eventType.createdAt, eventType.id).for("update");
  for (const page of pages) {
    let slug = page.slug;
    if (!page.deletedAt) {
      for (let number = 2; taken.has(slug); number++) slug = `${page.slug.slice(0, 58)}-${number}`.replace(/-+/g, "-");
      taken.add(slug);
      // The address that guests have keeps opening this page.
      await transaction.insert(handedPage).values({ userId: from, slug: page.slug, eventTypeId: page.id })
        .onConflictDoUpdate({ target: [handedPage.userId, handedPage.slug], set: { eventTypeId: page.id } });
    }
    await transaction.update(eventType).set({ userId: to, slug, hoursSetId: null, isDefault: page.isDefault && !first }).where(eq(eventType.id, page.id));
  }
  await transaction.update(bookingLink).set({ hostId: to }).where(eq(bookingLink.hostId, from));
  await transaction.update(poll).set({ hostId: to }).where(eq(poll.hostId, from));
  await transaction.update(booking).set({ hostId: to }).where(eq(booking.hostId, from));
  const known = transaction.select({ email: contact.email }).from(contact).where(eq(contact.hostId, to));
  await transaction.delete(contact).where(and(eq(contact.hostId, from), inArray(contact.email, known)));
  await transaction.update(contact).set({ hostId: to }).where(eq(contact.hostId, from));
  return pages.filter(({ deletedAt }) => !deletedAt).length;
}

/** Ends somebody's access and gives their work to a colleague, in one step. Then everybody in a coming meeting hears about it. */
export async function deactivate(admin: { id: string; workspaceId: string }, id: string, to: string, meetings: "hand" | "cancel") {
  if (id === admin.id) throw new PeopleError("You can’t deactivate yourself. Another admin can.");
  if (id === to) throw new PeopleError("Choose somebody else to take over.", 400);
  const done = await getDb().transaction(async (transaction) => {
    await lockPeople(transaction, admin.workspaceId);
    const person = await colleague(transaction, admin.workspaceId, id), next = await colleague(transaction, admin.workspaceId, to);
    if (person.deactivatedAt) throw new PeopleError("This person is deactivated already.");
    if (next.deactivatedAt) throw new PeopleError("Choose somebody who can sign in.");
    await keepAnAdmin(transaction, admin.workspaceId, id);
    // Bookings wait for this, so none is made with somebody who just left.
    await transaction.select({ id: user.id }).from(user).where(inArray(user.id, [id, to])).orderBy(user.id).for("no key update");
    const ahead = await transaction.select({ id: booking.id }).from(booking).where(coming(id)).orderBy(booking.startUtc).for("update");
    const ids = ahead.map(meeting => meeting.id), emails: string[] = [];
    if (meetings === "cancel" && ids.length) {
      const now = new Date();
      await transaction.update(booking).set({ status: "cancelled", cancelledAt: now, cancellationActor: "host", cancellationReason: `${person.name} no longer takes meetings here.`, updatedAt: now }).where(inArray(booking.id, ids));
      for (const meeting of ids) emails.push(...await queueBookingEmails(transaction, meeting, "left"));
    }
    const pages = await moveWork(transaction, id, to);
    if (meetings === "hand" && ids.length) {
      await transaction.update(booking).set({ placeChanges: sql`${booking.placeChanges} + 1`, updatedAt: new Date() }).where(inArray(booking.id, ids));
      for (const meeting of ids) emails.push(...await queueBookingEmails(transaction, meeting, "handed"));
    }
    await transaction.update(user).set({ deactivatedAt: new Date() }).where(eq(user.id, id));
    await endSharing(transaction, id);
    await transaction.delete(googleCalendarRequest).where(eq(googleCalendarRequest.hostId, id));
    await transaction.delete(googleCalendarConnection).where(eq(googleCalendarConnection.hostId, id));
    await transaction.delete(session).where(eq(session.userId, id));
    return { ids, emails, pages, person, next };
  });
  await deliverBookingEmails(done.emails);
  for (let index = 0; index < done.ids.length; index += 10) await Promise.all(done.ids.slice(index, index + 10).map(reconcileSavedBookingReminder));
  if (done.next.id !== admin.id && done.next.teamEmails && !done.next.emailUnconfirmed) await tellColleague(done.next, done.person.name, done.pages, meetings === "hand" ? done.ids : []);
  return { pages: done.pages, meetings: done.ids.length };
}

const some = (total: number, one: string) => `${total} ${one}${total === 1 ? "" : "s"}`;

/** The meetings are theirs now, so this names the ones that clash, and the places that led to somebody else. */
async function tellColleague(next: { id: string; email: string; timezone: string }, from: string, pages: number, ids: string[]) {
  const meetings = ids.length;
  const parts = [pages ? some(pages, "event type") : "", meetings ? some(meetings, "coming meeting") : ""].filter(Boolean);
  if (!parts.length || !bookingEmailConfigured()) return;
  const database = getDb();
  const clashes = ids.length ? await database.select({ start: booking.startUtc, end: booking.endUtc, ...meetingFields }).from(booking)
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id)).leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id)).leftJoin(poll, eq(booking.pollId, poll.id))
    .where(and(inArray(booking.id, ids), clashing(database, next.id, next.id))).orderBy(booking.startUtc) : [];
  const places = pages ? await database.select({ name: eventType.name, place: eventType.location }).from(eventType)
    .where(and(eq(eventType.userId, next.id), inArray(eventType.id, [...(await placesToCheck(next.id)).keys()]))).orderBy(eventType.name) : [];
  const few = (values: string[]) => [...values.slice(0, 10), ...(values.length > 10 ? [`and ${values.length - 10} more`] : [])].join("\n");
  const message = {
    heading: `You now have ${parts.join(" and ")}`, title: `${from} no longer takes meetings here, so an admin gave you their work.`,
    rows: [
      ...(clashes.length ? [{ label: "At the same time as a meeting you have", value: few(clashes.map(meeting => `${meetingTitle(meeting)}, ${meetingTime(meeting.start, meeting.end, next.timezone)}`)) }] : []),
      ...(places.length ? [{ label: `Check the place, it was ${from}’s`, value: few(places.map(({ name, place }) => `${name}: ${place}`)) }] : []),
    ],
    note: "Their links stay the same and now show your free times and your name. Past bookings and contacts are in your lists too. Add the coming meetings to your own calendar.",
    action: { label: meetings ? "See your bookings" : "See your event types", url: new URL(meetings ? "/dashboard/bookings" : "/dashboard/event-type", process.env.DAYMARK_APP_URL).href },
  };
  const outcome = await sendSecurityEmail(next.email, message.heading.replace(/[\r\n]+/g, " "), { text: emailText(message), html: emailHtml(message) });
  if (outcome !== "accepted") console.error("Handover email was not accepted", { outcome });
}

/** They can sign in again. What was handed over stays with the colleague. */
export async function reactivate(workspaceId: string, id: string) {
  return getDb().transaction(async (transaction) => {
    await lockPeople(transaction, workspaceId);
    const person = await colleague(transaction, workspaceId, id);
    if (!person.deactivatedAt) throw new PeopleError("This person is already active.");
    await transaction.update(user).set({ deactivatedAt: null, role: "member" }).where(eq(user.id, id));
  });
}

/** The first person starts with the samples: they show how the app looks in use. The sample host then disappears. */
export async function takeSamples(transaction: DbTransaction, sampleHost: string, to: string) {
  const [sample] = await transaction.select({ id: user.id }).from(user).where(and(eq(user.id, sampleHost), isNull(user.workspaceId))).for("update");
  if (!sample) return;
  for (const table of [availabilityRange, availabilityRule, availabilityOverride, blockedTime]) {
    await transaction.update(table).set({ userId: to }).where(eq(table.userId, sampleHost));
  }
  await moveWork(transaction, sampleHost, to);
  await transaction.delete(user).where(eq(user.id, sampleHost));
}
