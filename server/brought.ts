import { randomBytes } from "node:crypto";
import { and, count, desc, eq, inArray, max, sql } from "drizzle-orm";

import { getDb, type DbTransaction } from "./db";
import { normalizeEmail } from "./profile-validation";
import { booking, bookingAttendee, bookingEmail } from "./schema";

/** At the same time. */
export const maxBrought = 5;
/** Over the whole life of a meeting, so nobody can write to a long list by adding and removing. */
const maxBroughtEver = 10;

/** What went wrong with the added people, in words for the guest. */
export class BroughtError extends Error {
  readonly status: 400 | 409;
  constructor(message: string, status: 400 | 409 = 400) { super(message); this.status = status; }
}
export const notWithOthersMessage = "You can’t bring others to this meeting. Take the added people out.";

const yourselfMessage = "You are in this meeting already. Take your own address out of the added people.";

export function readBrought(value: unknown, guest: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxBrought) throw new BroughtError(`Add up to ${maxBrought} people.`);
  const emails = value.map(normalizeEmail);
  if (emails.some(email => email === null)) throw new BroughtError("Check the email addresses of the people you add.");
  if (emails.includes(normalizeEmail(guest))) throw new BroughtError(yourselfMessage);
  if (new Set(emails).size < emails.length) throw new BroughtError("You added the same address twice.");
  return emails as string[];
}

/** Under the lock of the booking. They are no contacts of the host: they only get the emails about this meeting. */
export async function insertBrought(transaction: DbTransaction, bookingId: string, emails: string[]) {
  if (!emails.length) return;
  const [meeting] = await transaction.select({ guest: booking.inviteeEmail, timezone: booking.inviteeTimezone, ever: booking.broughtEver, left: booking.broughtLeft }).from(booking).where(eq(booking.id, bookingId));
  const [now] = await transaction.select({
    brought: count(bookingAttendee.token), last: max(bookingAttendee.position), again: sql<string | null>`min(${bookingAttendee.email}) filter (where ${inArray(bookingAttendee.email, emails)})`,
  }).from(bookingAttendee).where(eq(bookingAttendee.bookingId, bookingId));
  if (emails.includes(normalizeEmail(meeting.guest)!)) throw new BroughtError(yourselfMessage);
  if (now.again) throw new BroughtError(`${now.again} is in this meeting already.`);
  const left = emails.find(email => meeting.left.includes(email));
  if (left) throw new BroughtError(`${left} left this meeting and can’t be added again.`, 409);
  if (now.brought + emails.length > maxBrought) throw new BroughtError(`Up to ${maxBrought} people can come with you.`, 409);
  if (meeting.ever + emails.length > maxBroughtEver) throw new BroughtError("People were added to this meeting too many times. Forward your booking email instead.", 409);
  await transaction.insert(bookingAttendee).values(emails.map((email, index) => ({
    // Nobody told us a name. Their own clock is unknown too, so they get the times in the guest's.
    id: crypto.randomUUID(), bookingId, name: email, email, timezone: meeting.timezone, token: randomBytes(24).toString("base64url"), position: (now.last ?? -1) + 1 + index,
  })));
  await transaction.update(booking).set({ broughtEver: meeting.ever + emails.length }).where(eq(booking.id, bookingId));
}

/** Under the lock of the booking. Emails on their way are stopped as well. */
export async function deleteBrought(transaction: DbTransaction, bookingId: string, who: { email: string } | { token: string }) {
  const [gone] = await transaction.delete(bookingAttendee).where(and(eq(bookingAttendee.bookingId, bookingId), sql`${bookingAttendee.token} is not null`,
    "email" in who ? eq(bookingAttendee.email, who.email) : eq(bookingAttendee.token, who.token))).returning({ email: bookingAttendee.email });
  if (!gone) return false;
  await transaction.update(bookingEmail).set({ status: "superseded" }).where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.recipient, gone.email), eq(bookingEmail.audience, "brought"), eq(bookingEmail.status, "pending")));
  if ("token" in who) await transaction.update(booking).set({ broughtLeft: sql`${booking.broughtLeft} || ${JSON.stringify([gone.email])}::jsonb` }).where(eq(booking.id, bookingId));
  return true;
}

/** Who was told about this meeting, or may have been. */
export async function toldAbout(transaction: Pick<DbTransaction, "select">, bookingId: string) {
  const rows = await transaction.select({ email: bookingEmail.recipient }).from(bookingEmail)
    .where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.audience, "brought"), inArray(bookingEmail.status, ["accepted", "unknown"])));
  return new Set(rows.map(({ email }) => email));
}

/** For the guest's own page: who came away without the latest email. */
export async function missedOut(bookingId: string) {
  const rows = await getDb().selectDistinctOn([bookingEmail.recipient], { email: bookingEmail.recipient, status: bookingEmail.status }).from(bookingEmail)
    .where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.audience, "brought"))).orderBy(bookingEmail.recipient, desc(bookingEmail.revision));
  return new Set(rows.filter(({ status }) => status === "limited" || status === "failed").map(({ email }) => email));
}
