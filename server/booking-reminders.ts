import { createHash } from "node:crypto";
import { CreateScheduleCommand, DeleteScheduleCommand, SchedulerClient, UpdateScheduleCommand } from "@aws-sdk/client-scheduler";
import { and, eq, gt, sql } from "drizzle-orm";
import { getDb, type DbTransaction } from "./db";
import { booking, bookingEmail, bookingLink, bookingNotificationReservation, bookingReminder, eventType, poll, type BookingReminderStatus } from "./schema";
import { reminderReservationId, retireReminderReservation } from "./booking-notification-budget";
import { providerEndpoint } from "./provider-endpoints";

export function reminderName(bookingId: string) {
  return "daymark-" + createHash("sha256").update(bookingId).digest("hex").slice(0, 48);
}

export function reminderConfigured() {
  return [process.env.AWS_REGION, process.env.AWS_SCHEDULER_GROUP, process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN, process.env.DAYMARK_REMINDER_FUNCTION_ARN].every(Boolean);
}

export function pendingReminderTime(startsAt: Date) {
  const scheduledFor = new Date(startsAt.getTime() - 5 * 60_000);
  return scheduledFor.getTime() > Date.now() + 60_000 ? scheduledFor : null;
}

export async function reconcileBookingReminder(bookingId: string) {
  const database = getDb();
  const [bookingRow] = await database.select({ limited: booking.limitNotifications }).from(booking).where(eq(booking.id, bookingId));
  if (!bookingRow) return;
  if (bookingRow.limited) {
    // Serialize this booking's provider operations with its revisions. The
    // budget lock is released before reconciliation or any provider call.
    await database.transaction(transaction => reconcileReminder(transaction, bookingId, true));
  } else {
    await reconcileReminder(database, bookingId, false);
  }
}

async function reconcileReminder(database: ReturnType<typeof getDb> | DbTransaction, bookingId: string, limited: boolean) {
  const query = database.select({
    status: booking.status, history: booking.rescheduleHistory, startsAt: booking.startUtc,
    recipient: booking.inviteeEmail, token: booking.confirmationToken,
    eventTitle: eventType.name, pollTitle: poll.title, oneOffTitle: bookingLink.meetingName,
  }).from(booking).leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(poll, eq(booking.pollId, poll.id)).leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .where(eq(booking.id, bookingId));
  const [record] = await (limited ? query.for("update", { of: booking }) : query);
  if (!record) return;
  const Name = reminderName(bookingId);
  const revision = record.history.length + (record.status === "cancelled" ? 1 : 0);
  const scheduledFor = new Date(record.startsAt.getTime() - 5 * 60_000);
  const persist = async (status: BookingReminderStatus) => {
    const values = { bookingId, scheduleName: Name, revision, status, scheduledFor, updatedAt: new Date() };
    await database.insert(bookingReminder).values(values).onConflictDoUpdate({ target: bookingReminder.bookingId, set: values });
  };
  if (!reminderConfigured()) {
    await persist("unconfigured"); return;
  }
  let deleteStatus: BookingReminderStatus | undefined;
  let retiredReservationId: string | undefined;
  if (record.status === "cancelled") deleteStatus = "cancelled";
  else if (!pendingReminderTime(record.startsAt)) deleteStatus = "too-soon";
  if (limited) {
    const [previous] = await database.select({
      status: bookingReminder.status, revision: bookingReminder.revision, emailId: bookingEmail.id,
    }).from(bookingReminder).leftJoin(bookingEmail, and(
      eq(bookingEmail.bookingId, bookingReminder.bookingId), eq(bookingEmail.revision, bookingReminder.revision),
    )).where(eq(bookingReminder.bookingId, bookingId));
    if (!deleteStatus) {
      const [email] = await database.select({ id: bookingEmail.id }).from(bookingEmail)
        .where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.revision, revision)));
      const [reservation] = email ? await database.select({ id: bookingNotificationReservation.id })
        .from(bookingNotificationReservation).where(and(
          eq(bookingNotificationReservation.id, reminderReservationId(email.id)),
          gt(bookingNotificationReservation.expiresAt, sql`clock_timestamp() at time zone 'UTC'`),
        )) : [];
      if (!reservation) deleteStatus = "limited";
    }
    if (deleteStatus && (!previous || !["scheduled", "failed"].includes(previous.status))) {
      await persist(deleteStatus);
      return;
    }
    if (!deleteStatus && previous?.revision === revision && previous.status === "scheduled") return;
    if (previous && (deleteStatus || previous.revision !== revision)) {
      retiredReservationId = previous.emailId ? reminderReservationId(previous.emailId) : `legacy-reminder:${bookingId}`;
    }
  }
  const endpoint = providerEndpoint("", "/scheduler");
  const client = new SchedulerClient({ region: process.env.AWS_REGION, ...(limited ? { maxAttempts: 1 } : {}), ...(endpoint ? { endpoint } : {}) });
  const options = limited ? { abortSignal: AbortSignal.timeout(3_000) } : undefined;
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
      await persist(deleteStatus); return;
    }
    const input = {
      Name, GroupName, ClientToken, State: "ENABLED" as const,
      ScheduleExpression: "at(" + scheduledFor.toISOString().slice(0, 19) + ")", ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" as const }, ActionAfterCompletion: "DELETE" as const,
      Target: { Arn: process.env.DAYMARK_REMINDER_FUNCTION_ARN!, RoleArn: process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN!,
        RetryPolicy: { MaximumEventAgeInSeconds: 3600, MaximumRetryAttempts: 0 },
        Input: JSON.stringify({ bookingId, token: record.token, recipient: record.recipient,
          title: record.pollTitle ?? record.oneOffTitle ?? record.eventTitle ?? "Meeting", startsAt: record.startsAt.toISOString() }),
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
    await persist("scheduled");
  } catch (error) {
    if (operation) {
      const failure = error as { name?: unknown; code?: unknown; $metadata?: { requestId?: unknown } } | null;
      const safeIdentifier = (value: unknown) =>
        typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !value.includes(record.token)
          ? value
          : undefined;
      console.warn("Booking reminder Scheduler operation failed", {
        operation,
        code: safeIdentifier(failure?.code) ?? safeIdentifier(failure?.name),
        requestId: safeIdentifier(failure?.$metadata?.requestId),
      });
    }
    await persist("failed");
  }
  finally { client.destroy(); }
}
