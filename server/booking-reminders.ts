import { createHash, createHmac } from "node:crypto";
import { CreateScheduleCommand, DeleteScheduleCommand, SchedulerClient, UpdateScheduleCommand } from "@aws-sdk/client-scheduler";
import { and, eq, gt, gte, isNull, sql } from "drizzle-orm";
import { getDb, type DbTransaction } from "./db";
import { bookingRevision, meetingFields, meetingLocation, meetingTitle } from "./meeting-details";
import { booking, bookingEmail, bookingLink, bookingNotificationReservation, bookingReminder, eventType, poll, user, type BookingReminderStatus } from "./schema";
import { reminderReservationId, retireReminderReservation, retireSupersededReminderReservations } from "./booking-notification-budget";
import { providerEndpoint } from "./provider-endpoints";

export function reminderName(bookingId: string) {
  return "daymark-" + createHash("sha256").update(bookingId).digest("hex").slice(0, 48);
}

export function reminderConfigured() {
  return [process.env.AWS_REGION, process.env.AWS_SCHEDULER_GROUP, process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN,
    process.env.DAYMARK_REMINDER_FUNCTION_ARN, process.env.DAYMARK_APP_SECRET].every(Boolean);
}

export function pendingReminderTime(startsAt: Date) {
  const scheduledFor = new Date(startsAt.getTime() - 5 * 60_000);
  return scheduledFor.getTime() > Date.now() + 60_000 ? scheduledFor : null;
}

export async function reconcileBookingReminder(bookingId: string) {
  // Serialize schedule changes and delivery claims with booking revisions.
  await getDb().transaction(transaction => reconcileReminder(transaction, bookingId));
}

/** The booking is already saved, so a reminder that cannot be arranged must not fail the request. */
export async function reconcileSavedBookingReminder(bookingId: string) {
  try { await reconcileBookingReminder(bookingId); }
  catch { console.error("Booking reminder could not be processed", { bookingId }); }
}

function activeReservation(database: DbTransaction, bookingId: string, revision: number, scheduledFor?: Date) {
  const id = sql<string>`coalesce('reminder:' || ${bookingEmail.id}, ${`legacy-reminder:${bookingId}`})`;
  return database.select({ id: bookingNotificationReservation.id })
    .from(bookingNotificationReservation).leftJoin(bookingEmail, and(
      eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.revision, revision), eq(bookingEmail.audience, "guest"),
    )).where(and(
      eq(bookingNotificationReservation.id, id),
      gt(bookingNotificationReservation.expiresAt, sql`clock_timestamp() at time zone 'UTC'`),
      scheduledFor && gte(bookingNotificationReservation.expiresAt, new Date(scheduledFor.getTime() + 86_400_000)),
    )).limit(1);
}

async function reconcileReminder(database: DbTransaction, bookingId: string) {
  const [record] = await database.select({
    status: booking.status, history: booking.rescheduleHistory, placeChanges: booking.placeChanges, startsAt: booking.startUtc,
    recipient: booking.inviteeEmail, token: booking.confirmationToken, limited: booking.limitNotifications,
    timezone: booking.inviteeTimezone, hostName: user.name, ...meetingFields,
  }).from(booking).innerJoin(user, eq(booking.hostId, user.id)).leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(poll, eq(booking.pollId, poll.id)).leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .where(eq(booking.id, bookingId)).for("update", { of: booking });
  if (!record) return;
  const Name = reminderName(bookingId);
  const revision = bookingRevision({ ...record, cancelled: record.status === "cancelled" });
  const scheduledFor = new Date(record.startsAt.getTime() - 5 * 60_000);
  const persist = async (status: BookingReminderStatus, installation?: {
    installedRevision: number | null; claimKey: string | null; claimedAt: null;
  }) => {
    const values = { bookingId, scheduleName: Name, revision, status, scheduledFor, updatedAt: new Date(), ...installation };
    await database.insert(bookingReminder).values(values).onConflictDoUpdate({ target: bookingReminder.bookingId, set: values });
  };
  const [previous] = await database.select({
    status: bookingReminder.status, installedRevision: bookingReminder.installedRevision, emailId: bookingEmail.id,
  }).from(bookingReminder).leftJoin(bookingEmail, and(
    eq(bookingEmail.bookingId, bookingReminder.bookingId), eq(bookingEmail.revision, bookingReminder.installedRevision),
    eq(bookingEmail.audience, "guest"),
  )).where(eq(bookingReminder.bookingId, bookingId));
  const installedRevision = previous?.installedRevision ?? null;
  if (record.limited && revision > 0) {
    await retireSupersededReminderReservations(database, bookingId, revision, installedRevision);
  }
  if (!reminderConfigured()) {
    await persist("unconfigured"); return;
  }
  let deleteStatus: BookingReminderStatus | undefined;
  if (record.status === "cancelled") deleteStatus = "cancelled";
  else if (!pendingReminderTime(record.startsAt)) deleteStatus = "too-soon";
  const [reservation] = !deleteStatus && record.limited ? await activeReservation(database, bookingId, revision, scheduledFor) : [];
  if (!deleteStatus && record.limited && !reservation) deleteStatus = "limited";
  if (deleteStatus && record.limited && installedRevision === null && previous?.status !== "failed") {
    await persist(deleteStatus);
    return;
  }
  if (!deleteStatus && installedRevision === revision) return;
  const retiredReservationId = record.limited && installedRevision !== null
    ? previous.emailId ? reminderReservationId(previous.emailId) : `legacy-reminder:${bookingId}`
    : undefined;
  const endpoint = providerEndpoint("", "/scheduler");
  const client = new SchedulerClient({ region: process.env.AWS_REGION, maxAttempts: 1, ...(endpoint ? { endpoint } : {}) });
  const options = { abortSignal: AbortSignal.timeout(3_000) };
  const GroupName = process.env.AWS_SCHEDULER_GROUP!;
  const ClientToken = createHash("sha256").update(bookingId + ":" + revision).digest("hex");
  let operation: "CreateSchedule" | "UpdateSchedule" | "DeleteSchedule" | undefined;
  try {
    if (deleteStatus) {
      operation = "DeleteSchedule";
      try { await client.send(new DeleteScheduleCommand({ Name, GroupName, ClientToken }), options); }
      catch (error) { if ((error as { name?: string } | null)?.name !== "ResourceNotFoundException") throw error; }
      operation = undefined;
      if (retiredReservationId) await retireReminderReservation(database, retiredReservationId);
      await persist(deleteStatus, { installedRevision: null, claimKey: null, claimedAt: null }); return;
    }
    // Keep the capability stable across retries of the same Scheduler operation.
    const claimKey = createHmac("sha256", process.env.DAYMARK_APP_SECRET!)
      .update(`daymark.reminder:${bookingId}:${revision}`).digest("hex");
    const input = {
      Name, GroupName, ClientToken, State: "ENABLED" as const,
      ScheduleExpression: "at(" + scheduledFor.toISOString().slice(0, 19) + ")", ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" as const }, ActionAfterCompletion: "DELETE" as const,
      Target: { Arn: process.env.DAYMARK_REMINDER_FUNCTION_ARN!, RoleArn: process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN!,
        RetryPolicy: { MaximumEventAgeInSeconds: 3600, MaximumRetryAttempts: 0 },
        Input: JSON.stringify({ bookingId, claimKey, token: record.token, recipient: record.recipient,
          title: meetingTitle(record), startsAt: record.startsAt.toISOString(),
          timezone: record.timezone, hostName: record.hostName, location: meetingLocation(record) }),
      },
    };
    operation = "CreateSchedule";
    try { await client.send(new CreateScheduleCommand(input), options); }
    catch (error) {
      if ((error as { name?: string } | null)?.name !== "ConflictException") throw error;
      operation = "UpdateSchedule";
      await client.send(new UpdateScheduleCommand(input), options);
    }
    operation = undefined;
    if (retiredReservationId) await retireReminderReservation(database, retiredReservationId);
    await persist("scheduled", { installedRevision: revision, claimKey, claimedAt: null });
  } catch (error) {
    if (!operation) throw error;
    const failure = error as { name?: unknown; code?: unknown; $metadata?: { requestId?: unknown } } | null;
    const safeIdentifier = (value: unknown) =>
      typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
      !value.includes(record.token) && !/[a-f0-9]{64}/.test(value)
        ? value
        : undefined;
    console.warn("Booking reminder Scheduler operation failed", {
      operation,
      code: safeIdentifier(failure?.code) ?? safeIdentifier(failure?.name),
      requestId: safeIdentifier(failure?.$metadata?.requestId),
    });
    // A failed replacement cannot be claimed. Keep the installed reservation
    // until Scheduler confirms its replacement or deletion.
    if (reservation && installedRevision !== revision) await retireReminderReservation(database, reservation.id);
    await persist("failed");
  }
  finally { client.destroy(); }
}

export function claimBookingReminder(event: {
  bookingId: string; token: string; recipient: string; startsAt: string; claimKey?: string;
}) {
  return getDb().transaction(async (transaction) => {
    const now = sql`clock_timestamp() at time zone 'UTC'`;
    const [current] = await transaction.select({
      limited: booking.limitNotifications, history: booking.rescheduleHistory, placeChanges: booking.placeChanges,
    }).from(booking).where(and(
      eq(booking.id, event.bookingId), eq(booking.confirmationToken, event.token),
      eq(booking.inviteeEmail, event.recipient), eq(booking.status, "active"),
      eq(booking.startUtc, new Date(event.startsAt)), gt(booking.startUtc, now),
    )).for("update");
    if (!current) return false;
    const revision = bookingRevision(current);
    if (current.limited && !(await activeReservation(transaction, event.bookingId, revision)).length) return false;
    const capability = event.claimKey ? eq(bookingReminder.claimKey, event.claimKey) : and(
      isNull(bookingReminder.claimKey),
      // Previously installed payloads only carry the receipt token.
      sql`${bookingReminder.scheduledFor} <= (${now}) + interval '1 minute'`,
    );
    const [claimed] = await transaction.update(bookingReminder).set({ claimedAt: sql`(${now})` }).where(and(
      eq(bookingReminder.bookingId, event.bookingId), eq(bookingReminder.installedRevision, revision),
      isNull(bookingReminder.claimedAt), capability,
    )).returning({ bookingId: bookingReminder.bookingId });
    return Boolean(claimed);
  });
}
