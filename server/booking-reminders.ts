import { createHash, createHmac, randomBytes } from "node:crypto";
import { CreateScheduleCommand, DeleteScheduleCommand, SchedulerClient, UpdateScheduleCommand } from "@aws-sdk/client-scheduler";
import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, type DbTransaction } from "./db";
import { bookingRevision, meetingFields, meetingLocation, meetingTitle, plainWords } from "./meeting-details";
import { toldAbout } from "./brought";
import { booking, bookingAttendee, bookingEmail, bookingLink, bookingNotificationReservation, bookingReminder, eventType, meetingReminder, poll, user, type BookingReminderStatus, type ReminderDelivery, type ReminderTime } from "./schema";
import { retireReminderReservations, retireSupersededReminderReservations } from "./booking-notification-budget";
import { providerEndpoint } from "./provider-endpoints";

/** Meetings from before reminders could be chosen. */
const earlierReminders: ReminderTime[] = [{ minutes: 5, host: false }];
export const reminderTimes = (own: ReminderTime[] | null) => own ?? earlierReminders;

export function reminderName(bookingId: string, minutes?: number) {
  return "daymark-" + createHash("sha256").update(minutes === undefined ? bookingId : `${bookingId}:${minutes}`).digest("hex").slice(0, 48);
}

export function reminderConfigured() {
  return [process.env.AWS_REGION, process.env.AWS_SCHEDULER_GROUP, process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN,
    process.env.DAYMARK_REMINDER_FUNCTION_ARN, process.env.DAYMARK_APP_SECRET].every(Boolean);
}

const minute = 60_000;
/** Whoever books too late for a reminder doesn't get it. */
const pending = (time: Date) => time.getTime() > Date.now() + minute;

/** The last reminder that can still go out. All reminders of a guest are one unit of the daily allowance, held until then. */
export function lastReminderTime(startsAt: Date, own: ReminderTime[] | null) {
  const times = reminderTimes(own).map(({ minutes }) => new Date(startsAt.getTime() - minutes * minute)).filter(pending);
  return times.length ? new Date(Math.max(...times.map(time => time.getTime()))) : null;
}

/** A version from before the update may still have written the old row, while both were running. */
async function takeOver(database: Pick<DbTransaction, "execute">, bookingId: string) {
  await database.execute(sql`insert into meeting_reminder (booking_id, minutes, schedule_name, revision, installed_revision, claim_key, claimed_at, status, scheduled_for, updated_at)
    select booking_id, 5, schedule_name, revision, installed_revision, claim_key, claimed_at, status, scheduled_for, updated_at
    from booking_reminder where booking_id = ${bookingId} and scheduled_for is not null
    on conflict (booking_id, minutes) do update set revision = excluded.revision, installed_revision = excluded.installed_revision, claim_key = excluded.claim_key,
      claimed_at = case when excluded.scheduled_for = meeting_reminder.scheduled_for then coalesce(meeting_reminder.claimed_at, excluded.claimed_at) else excluded.claimed_at end,
      status = excluded.status, scheduled_for = excluded.scheduled_for, updated_at = excluded.updated_at
    where excluded.updated_at > meeting_reminder.updated_at`);
  // Earlier claims don't change updated_at. Preserve delivery for the same time even
  // if the old scheduling row wasn't newer.
  await database.execute(sql`update meeting_reminder as current set claimed_at = old.claimed_at
    from booking_reminder as old where current.booking_id = ${bookingId} and old.booking_id = current.booking_id
      and current.minutes = 5 and current.scheduled_for = old.scheduled_for and current.claimed_at is null and old.claimed_at is not null`);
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

function activeReservation(database: DbTransaction, bookingId: string, revision: number) {
  const id = sql<string>`coalesce('reminder:' || ${bookingEmail.id}, ${`legacy-reminder:${bookingId}`})`;
  return database.select({ id: bookingNotificationReservation.id, expiresAt: bookingNotificationReservation.expiresAt })
    .from(bookingNotificationReservation).leftJoin(bookingEmail, and(
      eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.revision, revision), eq(bookingEmail.audience, "guest"),
    )).where(and(
      eq(bookingNotificationReservation.id, id),
      gt(bookingNotificationReservation.expiresAt, sql`clock_timestamp() at time zone 'UTC'`),
    )).limit(1);
}

async function reconcileReminder(database: DbTransaction, bookingId: string) {
  const [record] = await database.select({
    status: booking.status, history: booking.rescheduleHistory, placeChanges: booking.placeChanges, startsAt: booking.startUtc,
    token: booking.confirmationToken, limited: booking.limitNotifications, reminders: booking.reminders,
  }).from(booking).where(eq(booking.id, bookingId)).for("update");
  if (!record) return;
  const earlier = record.reminders === null;
  if (earlier) await takeOver(database, bookingId);
  const revision = bookingRevision({ ...record, cancelled: record.status === "cancelled" });
  const known = await database.select().from(meetingReminder).where(eq(meetingReminder.bookingId, bookingId));
  const times = reminderTimes(record.reminders).map(({ minutes, host }) => {
    const previous = known.find(row => row.minutes === minutes);
    const scheduledFor = new Date(record.startsAt.getTime() - minutes * minute), moved = previous?.scheduledFor.getTime() !== scheduledFor.getTime();
    // Tried already, and refused. Another try waits, unless the meeting moved.
    const again = !moved && previous?.claimedAt && previous.retryAt ? new Date(Math.max(previous.retryAt.getTime(), Date.now() + 1.5 * minute)) : null;
    return { minutes, host, previous, moved, again, installed: previous?.installedRevision ?? null, scheduledFor,
      name: previous?.scheduleName ?? reminderName(bookingId, earlier ? undefined : minutes) };
  });
  const persist = async ({ minutes, name, scheduledFor, moved, again }: (typeof times)[number], status: BookingReminderStatus, installation?: {
    installedRevision: number | null; claimKey: string | null; retryAt?: Date | null;
  }) => {
    // Another try is part of the same reminder: it keeps who got it. Anything else starts anew.
    const start = again || !(moved || installation) ? {} : { claimedAt: null, deliveries: {}, attempts: 0, retryAt: null };
    const values = { bookingId, minutes, scheduleName: name, revision, status, scheduledFor, updatedAt: new Date(), ...start, ...installation };
    await database.insert(meetingReminder).values(values).onConflictDoUpdate({ target: [meetingReminder.bookingId, meetingReminder.minutes], set: values });
  };
  // What the scheduler still holds from an earlier version of the meeting keeps its allowance until it is replaced or deleted.
  const held = new Set(times.flatMap(({ installed }) => installed ?? []));
  const retire = async () => {
    if (!record.limited) return;
    if (revision > 0) await retireSupersededReminderReservations(database, bookingId, revision, [...held]);
    if (earlier && !held.size) await retireReminderReservations(database, [`legacy-reminder:${bookingId}`]);
  };
  if (!reminderConfigured()) {
    for (const time of times) await persist(time, "unconfigured");
    await retire(); return;
  }

  const [reservation] = record.limited ? await activeReservation(database, bookingId, revision) : [];
  const endpoint = providerEndpoint("", "/scheduler");
  const client = new SchedulerClient({ region: process.env.AWS_REGION, maxAttempts: 1, ...(endpoint ? { endpoint } : {}) });
  const options = { abortSignal: AbortSignal.timeout(3_000) };
  const GroupName = process.env.AWS_SCHEDULER_GROUP!;
  const plan = times.map(time => {
    // It went out already, and the meeting didn't move.
    if (time.previous?.claimedAt && !time.moved && !time.again) { time.installed = null; return { time, act: false, stop: undefined, status: undefined }; }
    if (time.again) {
      const stop: BookingReminderStatus | undefined = record.status === "cancelled" ? "cancelled" : time.again >= record.startsAt ? "too-soon" : undefined;
      return { time, stop, status: stop ?? "scheduled" as const, act: !!stop || time.installed !== revision };
    }
    const refused = record.limited && (!reservation || reservation.expiresAt.getTime() < time.scheduledFor.getTime() + 86_400_000);
    const stop: BookingReminderStatus | undefined = record.status === "cancelled" ? "cancelled" : !pending(time.scheduledFor) ? "too-soon" : refused && !time.host ? "limited" : undefined;
    // Without an entry, the scheduler never got it or confirmed that it is gone.
    const never = time.installed === null && time.previous?.status !== "failed" && time.previous?.status !== "scheduled";
    return { time, stop, status: stop ?? (refused ? "limited" as const : "scheduled" as const), act: stop ? !never : time.installed !== revision };
  });
  const reach = async ({ minutes, scheduledFor, again, previous, name: Name }: (typeof times)[number], stop: boolean) => {
    const ClientToken = createHash("sha256").update((earlier ? `${bookingId}:${revision}` : `${bookingId}:${revision}:${minutes}`) + (again ? `:${previous?.attempts}` : "")).digest("hex");
    let operation: "CreateSchedule" | "UpdateSchedule" | "DeleteSchedule" = "DeleteSchedule";
    try {
      if (stop) {
        try { await client.send(new DeleteScheduleCommand({ Name, GroupName, ClientToken }), options); }
        catch (error) { if ((error as { name?: string } | null)?.name !== "ResourceNotFoundException") throw error; }
        return true;
      }
      const input = {
        Name, GroupName, ClientToken, State: "ENABLED" as const,
        ScheduleExpression: "at(" + (again ?? scheduledFor).toISOString().slice(0, 19) + ")", ScheduleExpressionTimezone: "UTC",
        FlexibleTimeWindow: { Mode: "OFF" as const }, ActionAfterCompletion: "DELETE" as const,
        Target: { Arn: process.env.DAYMARK_REMINDER_FUNCTION_ARN!, RoleArn: process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN!,
          RetryPolicy: { MaximumEventAgeInSeconds: 3600, MaximumRetryAttempts: 0 },
          // Nobody's name or address waits in the scheduler. The app says who gets it when it is time.
          Input: JSON.stringify({ bookingId, minutes, claimKey: reminderKey(bookingId, revision, minutes) }),
        },
      };
      operation = "CreateSchedule";
      try { await client.send(new CreateScheduleCommand(input), options); }
      catch (error) {
        if ((error as { name?: string } | null)?.name !== "ConflictException") throw error;
        operation = "UpdateSchedule";
        await client.send(new UpdateScheduleCommand(input), options);
      }
      return true;
    } catch (error) {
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
      return false;
    }
  };
  // Together, so a slow one takes no time from the others.
  const reached = await Promise.all(plan.map(({ time, stop, act }) => act ? reach(time, !!stop) : null)).finally(() => client.destroy());
  for (const [index, { time, stop, status }] of plan.entries()) {
    // Nothing to ask of the scheduler: only what never got there is written down.
    if (reached[index] === null) { if (stop) await persist(time, stop); continue; }
    // A failed replacement cannot be claimed.
    if (!reached[index]) { await persist(time, "failed", time.again ? { installedRevision: time.installed, claimKey: null, retryAt: null } : undefined); continue; }
    time.installed = stop ? null : revision;
    await persist(time, status!, { installedRevision: time.installed, claimKey: stop ? null : reminderKey(bookingId, revision, time.minutes), ...(time.again ? { retryAt: stop ? null : time.again } : {}) });
  }
  held.clear();
  for (const { installed } of times) if (installed !== null) held.add(installed);
  await retire();
  // Nothing waits for this version of the meeting, so its reminders need no allowance any more.
  if (reservation && !held.has(revision)) await retireReminderReservations(database, [reservation.id]);
}

const reminderKey = (bookingId: string, revision: number, minutes: number) =>
  createHmac("sha256", process.env.DAYMARK_APP_SECRET!).update(`daymark.reminder:${bookingId}:${revision}:${minutes}`).digest("hex");

export type ReminderMessage = {
  /** Who it is, for the word on what became of it. */ to: string;
  recipient: string; title: string; startsAt: string; timezone: string; with: string; location: string | null; path: string; action: string; note?: string;
};
const now = sql`clock_timestamp() at time zone 'UTC'`;

/** Called after a valid legacy claim, while the booking remains locked. Both app versions share delivery of the installed revision. */
async function mirrorEarlierClaim(transaction: DbTransaction, bookingId: string, revision: number) {
  const match = and(eq(bookingReminder.bookingId, bookingId), eq(bookingReminder.installedRevision, revision));
  const [earlier] = await transaction.select({ claimedAt: bookingReminder.claimedAt }).from(bookingReminder).where(match);
  if (!earlier) return true; // No old version installed this revision.
  if (earlier.claimedAt) return false;
  const [mirrored] = await transaction.update(bookingReminder).set({ claimedAt: now }).where(and(match, isNull(bookingReminder.claimedAt))).returning({ bookingId: bookingReminder.bookingId });
  return Boolean(mirrored);
}

/** Hands out one reminder, once: who gets it now, and what the meeting looks like now. */
export function claimReminder({ bookingId, minutes, claimKey }: { bookingId: string; minutes: number; claimKey: string }) {
  return getDb().transaction(async (transaction): Promise<ReminderMessage[]> => {
    const [current] = await transaction.select({
      guest: booking.inviteeEmail, guestName: booking.inviteeName, guestTimezone: booking.inviteeTimezone, token: booking.confirmationToken, startsAt: booking.startUtc,
      limited: booking.limitNotifications, reminders: booking.reminders, off: booking.remindersOff, history: booking.rescheduleHistory, placeChanges: booking.placeChanges,
      host: { name: user.name, email: user.email, timezone: user.timezone, wants: user.reminderEmails, unconfirmed: user.emailUnconfirmed, left: user.deactivatedAt }, ...meetingFields,
    }).from(booking).innerJoin(user, eq(booking.hostId, user.id)).leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
      .leftJoin(poll, eq(booking.pollId, poll.id)).leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
      .where(and(eq(booking.id, bookingId), eq(booking.status, "active"), gt(booking.startUtc, now))).for("update", { of: booking });
    const chosen = current && reminderTimes(current.reminders).find(time => time.minutes === minutes);
    if (!chosen) return [];
    const revision = bookingRevision(current);
    if (current.reminders === null) await takeOver(transaction, bookingId);
    const { host } = current, hostEmail = host.email.toLowerCase();
    const about = { title: meetingTitle(current), startsAt: current.startsAt.toISOString(), location: meetingLocation(current) };
    const messages: ReminderMessage[] = [];
    if (!current.off && (!current.limited || (await activeReservation(transaction, bookingId, revision)).length)) messages.push({
      ...about, to: "guest", recipient: current.guest, timezone: current.guestTimezone, with: host.name, path: "/booking/" + current.token,
      action: "Open your booking", note: "You can change, cancel or turn off reminders for this meeting on that page.",
    });
    if (chosen.host && host.wants && !host.unconfirmed && !host.left && hostEmail !== current.guest) messages.push({
      ...about, to: "host", recipient: hostEmail, timezone: host.timezone, with: plainWords(current.guestName), path: "/dashboard/bookings/" + bookingId,
      action: "Open the booking", note: "You can turn these off in Settings, under Notifications.",
    });
    // The people the guest brought, as long as an email about the meeting reached them. Their own reminders stay on when the guest's are off.
    const told = await toldAbout(transaction, bookingId);
    for (const person of told.size ? await transaction.select({ id: bookingAttendee.id, email: bookingAttendee.email, timezone: bookingAttendee.timezone, token: bookingAttendee.token })
      .from(bookingAttendee).where(and(eq(bookingAttendee.bookingId, bookingId), isNotNull(bookingAttendee.token))).orderBy(asc(bookingAttendee.position)) : []) {
      if (told.has(person.email) && person.email !== hostEmail) messages.push({
        ...about, to: person.id, recipient: person.email, timezone: person.timezone ?? current.guestTimezone, with: host.name, path: "/booking/with/" + person.token,
        action: "Open the meeting", note: `${plainWords(current.guestName)} added you. You can take yourself off on that page.`,
      });
    }
    const mine = and(eq(meetingReminder.bookingId, bookingId), eq(meetingReminder.minutes, minutes), eq(meetingReminder.claimKey, claimKey),
      eq(meetingReminder.installedRevision, revision), or(isNull(meetingReminder.claimedAt), isNotNull(meetingReminder.retryAt)));
    const [waiting] = await transaction.select({ claimedAt: meetingReminder.claimedAt, deliveries: meetingReminder.deliveries }).from(meetingReminder).where(mine);
    if (!waiting) return [];
    // Another try is only for those whose email was refused.
    const due = waiting.claimedAt ? messages.filter(({ to }) => waiting.deliveries[to] === "refused") : messages;
    if (!due.length) return [];
    const [claimed] = await transaction.update(meetingReminder).set(handedOut(due.map(({ to }) => to))).where(mine).returning({ minutes: meetingReminder.minutes });
    // Another try has nothing to share with the earlier version: that one claimed it as well the first time.
    if (!claimed || (!waiting.claimedAt && current.reminders === null && !await mirrorEarlierClaim(transaction, bookingId, revision))) return [];
    return due;
  });
}

/** From here on it may have reached them, so only a clear refusal brings another try. */
const handedOut = (people: string[]) => ({
  claimedAt: now, retryAt: null, attempts: sql`${meetingReminder.attempts} + 1`,
  deliveries: sql`${meetingReminder.deliveries} || ${JSON.stringify(Object.fromEntries(people.map(to => [to, "unknown"])))}::jsonb`,
});

/** What the email service said. Whoever was refused gets another try, until the next reminder or shortly before the meeting. */
export function reportReminder({ bookingId, minutes, claimKey, results }: { bookingId: string; minutes: number; claimKey: string; results: Record<string, ReminderDelivery> }) {
  return getDb().transaction(async (transaction) => {
    const [meeting] = await transaction.select({ status: booking.status, startsAt: booking.startUtc, reminders: booking.reminders }).from(booking).where(eq(booking.id, bookingId)).for("update");
    const mine = and(eq(meetingReminder.bookingId, bookingId), eq(meetingReminder.minutes, minutes), eq(meetingReminder.claimKey, claimKey), isNotNull(meetingReminder.claimedAt), isNull(meetingReminder.retryAt));
    const [reminder] = await transaction.select().from(meetingReminder).where(mine);
    if (!meeting || !reminder) return false;
    const news = Object.entries(results).filter(([to]) => reminder.deliveries[to] === "unknown");
    if (!news.length) return true;
    const deliveries = { ...reminder.deliveries, ...Object.fromEntries(news) };
    let retryAt: Date | null = null;
    if (meeting.status === "active" && Object.values(deliveries).includes("refused")) {
      const times = reminderTimes(meeting.reminders), own = times.find(time => time.minutes === minutes);
      // The next reminder says the same, as long as it goes to the same people.
      const following = Math.max(0, ...times.filter(time => time.minutes < minutes && (time.host || !own?.host)).map(time => time.minutes));
      const last = meeting.startsAt.getTime() - following * minute - minute, wait = Math.min(60, 2 ** reminder.attempts) * minute;
      if (last > Date.now() + 1.5 * minute) retryAt = new Date(Math.min(Date.now() + wait, last));
    }
    await transaction.update(meetingReminder).set({ deliveries, updatedAt: new Date(), ...(retryAt ? {
      // The entry that just went out may still be there, so the next one has its own name.
      retryAt, installedRevision: null, scheduleName: `${reminderName(bookingId, minutes)}-${randomBytes(3).toString("hex")}`,
    } : {}) }).where(mine);
    if (retryAt) await reconcileReminder(transaction, bookingId);
    return true;
  });
}

/** A reminder that an earlier version scheduled. It carries its own message, and goes out only when nothing changed since. */
export function claimEarlierReminder(event: {
  bookingId: string; token: string; recipient: string; startsAt: string; claimKey?: string;
}) {
  return getDb().transaction(async (transaction) => {
    const [current] = await transaction.select({
      limited: booking.limitNotifications, history: booking.rescheduleHistory, placeChanges: booking.placeChanges, off: booking.remindersOff, reminders: booking.reminders,
    }).from(booking).where(and(
      eq(booking.id, event.bookingId), eq(booking.confirmationToken, event.token),
      eq(booking.inviteeEmail, event.recipient), eq(booking.status, "active"),
      eq(booking.startUtc, new Date(event.startsAt)), gt(booking.startUtc, now),
    )).for("update");
    if (!current || current.off || current.reminders) return false;
    await takeOver(transaction, event.bookingId);
    const revision = bookingRevision(current);
    if (current.limited && !(await activeReservation(transaction, event.bookingId, revision)).length) return false;
    const capability = event.claimKey ? eq(meetingReminder.claimKey, event.claimKey) : and(
      isNull(meetingReminder.claimKey),
      // Previously installed payloads only carry the receipt token.
      sql`${meetingReminder.scheduledFor} <= (${now}) + interval '1 minute'`,
    );
    const [claimed] = await transaction.update(meetingReminder).set(event.claimKey ? handedOut(["guest"]) : { claimedAt: now }).where(and(
      eq(meetingReminder.bookingId, event.bookingId), eq(meetingReminder.minutes, earlierReminders[0].minutes), eq(meetingReminder.installedRevision, revision),
      isNull(meetingReminder.claimedAt), capability,
    )).returning({ bookingId: meetingReminder.bookingId });
    return Boolean(claimed) && await mirrorEarlierClaim(transaction, event.bookingId, revision);
  });
}

/** Only for the guest. The scheduler keeps its entries, so turning them on again works at once. */
export async function turnGuestReminders(token: string, on: boolean) {
  const [changed] = await getDb().update(booking).set({ remindersOff: !on })
    .where(and(eq(booking.confirmationToken, token), eq(booking.status, "active"), gt(booking.startUtc, now))).returning({ id: booking.id });
  return !!changed;
}
