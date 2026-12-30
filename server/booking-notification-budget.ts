import { and, eq, gt, inArray, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { DbTransaction } from "./db";
import { bookingEmail, bookingNotificationReservation } from "./schema";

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

export async function retireReminderReservation(transaction: Pick<DbTransaction, "update">, id: string) {
  const table = bookingNotificationReservation;
  // A successful deletion or replacement ends the outstanding delivery.
  // Keep it charged for up to one more window.
  await transaction.update(table).set({
    expiresAt: sql`least(${table.expiresAt}, ${rollingExpiry})`,
  }).where(eq(table.id, id));
}

export async function retireSupersededReminderReservations(
  transaction: DbTransaction, bookingId: string, revision: number, installedRevision: number | null,
) {
  // The booking lock keeps the installed revision stable while skipped
  // revisions are retired. The installed reminder still needs provider confirmation.
  const superseded = transaction.select({ id: sql<string>`'reminder:' || ${bookingEmail.id}` })
    .from(bookingEmail).where(and(
      eq(bookingEmail.bookingId, bookingId),
      eq(bookingEmail.audience, "guest"),
      lt(bookingEmail.revision, revision),
      installedRevision === null ? undefined : ne(bookingEmail.revision, installedRevision),
    ));
  const table = bookingNotificationReservation;
  await transaction.update(table).set({ expiresAt: rollingExpiry })
    .where(and(inArray(table.id, superseded), gt(table.expiresAt, rollingExpiry)));
}

export async function reserveBookingNotifications(
  transaction: DbTransaction,
  { hostId, recipient }: { hostId: string; recipient: string },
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
  const host = eq(table.hostId, hostId);
  const mailbox = eq(table.recipient, recipient);
  const [usage] = await transaction.select({
    host: sql<number>`count(*) filter (where ${host})`.mapWith(Number),
    recipient: sql<number>`count(*) filter (where ${mailbox})`.mapWith(Number),
  }).from(table).where(and(
    gt(table.expiresAt, now),
    or(host, mailbox),
    notInArray(table.id, reservations.map(({ id }) => id)),
  ));
  const hostLimit = configuredLimit(process.env.DAYMARK_UNVERIFIED_BOOKING_HOST_LIMIT, 20);
  const recipientLimit = configuredLimit(process.env.DAYMARK_UNVERIFIED_BOOKING_RECIPIENT_LIMIT, 4);
  if (usage.host + reservations.length > hostLimit || usage.recipient + reservations.length > recipientLimit) return false;

  // Keep outstanding reminders charged until a full window after their planned delivery.
  await transaction.insert(table).values(reservations.map(({ id, scheduledFor }) => ({
    id, hostId, recipient,
    expiresAt: new Date(Math.max(now.getTime(), scheduledFor?.getTime() ?? 0) + windowMs),
  }))).onConflictDoUpdate({ target: table.id, set: { expiresAt: sql`excluded.expires_at` } });
  return true;
}
