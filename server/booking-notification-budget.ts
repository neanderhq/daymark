import { createHmac } from "node:crypto";
import { and, eq, gt, inArray, like, lt, lte, notInArray, notLike, or, sql } from "drizzle-orm";
import type { DbTransaction } from "./db";
import { booking, bookingEmail, bookingNotificationReservation } from "./schema";

const windowMs = 24 * 60 * 60_000;
const rollingExpiry = sql`(clock_timestamp() at time zone 'UTC') + ${windowMs}::double precision * interval '1 millisecond'`;

function configuredLimit(value: string | undefined, fallback: number) {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const limit = Number(value);
  return Number.isSafeInteger(limit) ? limit : fallback;
}

export function reminderReservationId(emailId: string) {
  return `reminder:${emailId}`;
}

/** Says who brought somebody, without their address. One mailbox counts once, whatever stands after a plus. */
export function broughtReservationId(guest: string, id: string) {
  return `brought:${createHmac("sha256", process.env.DAYMARK_APP_SECRET ?? "").update("daymark.brought:" + guest.toLowerCase().replace(/\+[^@]*(?=@)/, "")).digest("hex").slice(0, 24)}:${id}`;
}

export async function retireReminderReservations(transaction: Pick<DbTransaction, "update">, ids: string[]) {
  const table = bookingNotificationReservation;
  // A successful deletion or replacement ends the outstanding delivery.
  // Keep it charged for up to one more window.
  await transaction.update(table).set({
    expiresAt: sql`least(${table.expiresAt}, ${rollingExpiry})`,
  }).where(inArray(table.id, ids));
}

export async function retireSupersededReminderReservations(
  transaction: DbTransaction, bookingId: string, revision: number, installed: number[],
) {
  // The booking lock keeps the installed revisions stable while skipped
  // revisions are retired. An installed reminder still needs provider confirmation.
  const superseded = transaction.select({ id: sql<string>`'reminder:' || ${bookingEmail.id}` })
    .from(bookingEmail).where(and(
      eq(bookingEmail.bookingId, bookingId),
      eq(bookingEmail.audience, "guest"),
      lt(bookingEmail.revision, revision),
      installed.length ? notInArray(bookingEmail.revision, installed) : undefined,
    ));
  const table = bookingNotificationReservation;
  await transaction.update(table).set({ expiresAt: rollingExpiry })
    .where(and(inArray(table.id, superseded), gt(table.expiresAt, rollingExpiry)));
}

export async function reserveBookingNotifications(
  transaction: DbTransaction,
  { hostId, recipient, pool }: { hostId: string; recipient: string; pool: "added" | "guest" | "brought" },
  reservations: { id: string; scheduledFor?: Date }[],
) {
  if (!reservations.length) return true;
  // A shared transaction lock covers both scopes, including across app instances.
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended('daymark.booking-notification', 0))`);
  const { rows: [{ nowMs }] } = await transaction.execute<{ nowMs: number }>(
    sql`select (extract(epoch from clock_timestamp()) * 1000)::double precision as "nowMs"`,
  );
  const now = new Date(nowMs);
  const table = bookingNotificationReservation;
  await transaction.delete(table).where(lte(table.expiresAt, now));
  // Guests who booked for themselves have their own, wider allowance. Reminders are left out of it: each follows an email
  // that was counted, and a host with many meetings ahead would otherwise run out.
  const guests = pool === "guest", brought = pool === "brought", guestMail = like(table.id, "guest:%");
  const guestReminder = sql`exists (select 1 from ${bookingEmail} join ${booking} on ${booking.id} = ${bookingEmail.bookingId}
    where 'reminder:' || ${bookingEmail.id} = ${table.id} and ${booking.pollId} is null)`;
  // People a guest brought never use up what others need, and one guest gets a tenth of it at most.
  const broughtMail = like(table.id, "brought:%"), sameGuest = brought ? like(table.id, reservations[0].id.split(":").slice(0, 2).join(":") + ":%") : sql`false`;
  const host = and(eq(table.hostId, hostId), brought ? broughtMail : guests ? guestMail : sql`not (${guestMail} or ${guestReminder} or ${broughtMail})`);
  const mailbox = and(eq(table.recipient, recipient), brought ? broughtMail : and(notLike(table.id, "brought:%"), guests ? notLike(table.id, "reminder:%") : undefined));
  const [usage] = await transaction.select({
    host: sql<number>`count(*) filter (where ${host})`.mapWith(Number),
    recipient: sql<number>`count(*) filter (where ${mailbox})`.mapWith(Number),
    guest: sql<number>`count(*) filter (where ${sameGuest})`.mapWith(Number),
  }).from(table).where(and(
    gt(table.expiresAt, now),
    or(host, mailbox, sameGuest),
    notInArray(table.id, reservations.map(({ id }) => id)),
  ));
  const hostLimit = brought ? 200 : guests ? 300 : configuredLimit(process.env.DAYMARK_UNVERIFIED_BOOKING_HOST_LIMIT, 20);
  const recipientLimit = guests ? 10 : configuredLimit(process.env.DAYMARK_UNVERIFIED_BOOKING_RECIPIENT_LIMIT, 4);
  const wanted = guests ? reservations.filter(({ scheduledFor }) => !scheduledFor).length : reservations.length;
  if (usage.host + wanted > hostLimit || usage.recipient + wanted > recipientLimit || (brought && usage.guest + wanted > 20)) return false;

  // Keep outstanding reminders charged until a full window after their planned delivery.
  await transaction.insert(table).values(reservations.map(({ id, scheduledFor }) => ({
    id, hostId, recipient,
    expiresAt: new Date(Math.max(now.getTime(), scheduledFor?.getTime() ?? 0) + windowMs),
  }))).onConflictDoUpdate({ target: table.id, set: { expiresAt: sql`excluded.expires_at` } });
  return true;
}
