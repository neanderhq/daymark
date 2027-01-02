import { reserveOpenBooking, tooManyBookings } from "./booking-limits";
import { meetingFields, meetingLocation } from "./meeting-details";
import {
  googleBusyTimes,
  recordCalendarFailure,
  requireCurrentBookingCalendar,
  snapshotBookingCalendar,
  type BookingCalendarSnapshot,
} from "./google-calendar";
import { BroughtError, deleteBrought, insertBrought, notWithOthersMessage } from "./brought";
import { bookingEmailConfigured, deliverBookingEmails, queueBookingEmails } from "./booking-email";
import {
  bookingVerificationResponse,
  consumeBookingRecipient,
  prepareBookingRecipient,
  type BookingRecipientProof,
} from "./booking-verification";
import { reconcileSavedBookingReminder } from "./booking-reminders";
import { randomBytes } from "node:crypto";

import { and, eq, gt } from "drizzle-orm";

import { upsertBookingContact } from "./contacts";
import { getDb } from "./db";
import { getPollBallots } from "./poll-ballots";
import { RetiredPublicBookingLinkError, runLockedBookingWrite } from "./public-booking-identity";
import { getPublicEvent } from "./public-usernames";
import {
  invalidEmailMessage,
  invalidTimezoneMessage,
  normalizeEmail,
  normalizeUserName,
} from "./profile-validation";
import { invalidQuestionDetailsMessage, isUniqueViolation } from "./scheduling";
import { booking, bookingAnswer, bookingAttendee, bookingLink, eventType, poll, pollOption, user, usualReminders } from "./schema";
import {
  bufferedInterval,
  getAvailableProposedStarts,
  getAvailableSlots,
  getSchedule,
  intervalsOverlap,
  takenTimes,
} from "./slots";
import { getDateInTimezone, isIanaTimezone } from "./timezone";

export const invalidBookingDetailsMessage = "Enter valid booking details.";
export const slotTakenMessage = "This time was just booked. Choose another.";
export const invalidCancellationReasonMessage = "Keep the cancellation reason under 500 characters.";
export const bookingNotAvailableMessage = "This booking is no longer available to change.";
export const pollNotOpenMessage = "This poll is no longer open.";
export const invalidAttendeeMessage = "Enter a valid attendee name and email.";

export class SlotTakenError extends Error {
  constructor() {
    super(slotTakenMessage);
  }
}

export class StaleBookingDetailsError extends Error {
  constructor() {
    super("Choose an available time.");
  }
}

export class BookingNotFoundError extends Error {
  constructor() {
    super("Booking not found.");
  }
}

export class BookingNotAvailableError extends Error {
  constructor() {
    super(bookingNotAvailableMessage);
  }
}

export class BookingLinkNotFoundError extends Error {
  constructor() {
    super("This link is no longer available.");
  }
}

export class BookingLinkAlreadyUsedError extends Error {
  constructor() {
    super("This link has already been used");
  }
}

export class BookingLinkUnavailableError extends Error {
  constructor() {
    super("This link is no longer available");
  }
}

export class BookingLinkNotActiveError extends Error {
  constructor() {
    super("This link is no longer active.");
  }
}

export class TooManyMovesError extends Error {
  constructor() {
    super("This meeting was moved many times already. Contact the host to change it again.");
  }
}

export class OneOffBookingCannotRescheduleError extends Error {
  constructor() {
    super("The times of a one-off link are fixed. Cancel this booking and send a new link.");
  }
}

export function validateCancellationReason(value: unknown):
  | { ok: true; value: string | null }
  | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: invalidCancellationReasonMessage };
  const reason = value.trim();
  if (reason.length > 500) return { ok: false, error: invalidCancellationReasonMessage };
  return { ok: true, value: reason.length === 0 ? null : reason };
}

export type BookingInput = {
  inviteeName: string;
  inviteeEmail: string;
  inviteeTimezone: string;
  startUtc: Date;
  answers: { questionId: string; questionLabel: string; answer: string }[];
};

export function validateBookingInput(
  body: Record<string, unknown>,
  questions: {
    id: string;
    label: string;
    questionType: "short_text" | "long_text" | "single_choice";
    options: string[] | null;
    required: boolean;
  }[],
): { ok: true; value: BookingInput } | { ok: false; error: string } {
  const inviteeName = normalizeUserName(body.name);
  if (inviteeName === null) return { ok: false, error: "Enter your name." };
  if (/:\/\/|www\.|\p{Cc}/iu.test(inviteeName)) return { ok: false, error: "Enter your name without a link." };

  const inviteeEmail = normalizeEmail(body.email);
  if (inviteeEmail === null) return { ok: false, error: invalidEmailMessage };

  if (!isIanaTimezone(body.timezone)) return { ok: false, error: invalidTimezoneMessage };
  const inviteeTimezone = body.timezone;

  if (typeof body.startUtc !== "string") return { ok: false, error: invalidBookingDetailsMessage };
  const startTimestamp = Date.parse(body.startUtc);
  const startUtc = new Date(startTimestamp);
  if (!Number.isFinite(startTimestamp) || startUtc.toISOString() !== body.startUtc) {
    return { ok: false, error: invalidBookingDetailsMessage };
  }

  if (!Array.isArray(body.answers)) return { ok: false, error: invalidBookingDetailsMessage };
  const questionById = new Map(questions.map((question) => [question.id, question]));
  const answerByQuestionId = new Map<string, string>();

  for (const item of body.answers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: invalidBookingDetailsMessage };
    }
    const answerRecord = item as Record<string, unknown>;
    if (
      Object.keys(answerRecord).length !== 2 ||
      !Object.hasOwn(answerRecord, "questionId") ||
      !Object.hasOwn(answerRecord, "answer") ||
      typeof answerRecord.questionId !== "string" ||
      answerRecord.questionId.length === 0 ||
      typeof answerRecord.answer !== "string"
    ) {
      return { ok: false, error: invalidBookingDetailsMessage };
    }

    const question = questionById.get(answerRecord.questionId);
    if (!question || answerByQuestionId.has(question.id)) {
      return { ok: false, error: invalidQuestionDetailsMessage };
    }
    answerByQuestionId.set(question.id, answerRecord.answer);
  }

  for (const question of questions) {
    const answer = answerByQuestionId.get(question.id) ?? "";
    if (question.required && answer.trim().length === 0) {
      return { ok: false, error: "Answer the required questions." };
    }
    if (answer.trim().length === 0) {
      answerByQuestionId.delete(question.id);
      continue;
    }
    if (question.questionType === "single_choice") {
      if (!question.options?.includes(answer)) return { ok: false, error: "Choose one of the options." };
      continue;
    }
    const maxLength = question.questionType === "short_text" ? 500 : 2000;
    if (answer.length > maxLength) return { ok: false, error: invalidQuestionDetailsMessage };
  }

  return {
    ok: true,
    value: {
      inviteeName,
      inviteeEmail,
      inviteeTimezone,
      startUtc,
      answers: questions
        .filter((question) => answerByQuestionId.has(question.id))
        .map((question) => ({
          questionId: question.id,
          questionLabel: question.label,
          answer: answerByQuestionId.get(question.id) ?? "",
        })),
    },
  };
}

type Attendee = { name: string; email: string; timezone?: string | null };

type NewBooking = {
  hostId: string;
  eventTypeId?: string;
  publicLink?: { username: string; eventSlug: string };
  bookingLinkId?: string;
  startUtc: Date;
  endUtc: Date;
  inviteeName: string;
  inviteeEmail: string;
  inviteeTimezone: string;
  answers: BookingInput["answers"];
  durationMinutes?: number;
  pollId?: string;
  attendees?: Attendee[];
  /** Emails of the people the guest brings. */
  brought?: string[];
  /** A place for this meeting alone. */
  location?: string;
};

export async function createBooking(input: Omit<NewBooking, "publicLink" | "bookingLinkId">) {
  const result = await writeBooking(input);
  if (result.kind !== "created") throw new Error(invalidBookingDetailsMessage);
  return { id: result.id, confirmationToken: result.confirmationToken };
}

type PublicBooking = Omit<NewBooking, "pollId" | "attendees" | "durationMinutes" | "location"> & (
  | { publicLink: NonNullable<NewBooking["publicLink"]>; eventTypeId: string; bookingLinkId?: never }
  | { bookingLinkId: string; publicLink?: never }
);

export async function createPublicBooking(
  input: PublicBooking, { verificationCode, resendCode = false, sender = null }: { verificationCode?: unknown; resendCode?: boolean; sender?: string | null } = {},
): Promise<Response> {
  const email = normalizeEmail(input.inviteeEmail);
  if (email === null) throw new Error(invalidBookingDetailsMessage);
  // The host chooses per event type. A one-off link was sent to somebody and has no event type.
  const [event] = input.eventTypeId ? await getDb().select({ bringsOthers: eventType.bringsOthers, requireEmailCode: eventType.requireEmailCode }).from(eventType).where(eq(eventType.id, input.eventTypeId)) : [];
  // Whoever writes to others through this form first shows that their own address is real.
  const withOthers = !!input.brought?.length;
  if (withOthers && (!event?.bringsOthers || !bookingEmailConfigured())) throw new BroughtError(notWithOthersMessage);
  let proof: BookingRecipientProof | undefined;
  if (event?.requireEmailCode || withOthers) {
    const recipient = await prepareBookingRecipient(input.hostId, email, verificationCode, resendCode);
    if (recipient.kind !== "verified") return bookingVerificationResponse(recipient);
    proof = recipient.proof;
  }

  const { rules } = await getSchedule(input.hostId, input.eventTypeId);
  const calendar = await snapshotBookingCalendar(input.hostId, bufferedInterval(input.startUtc, input.endUtc, rules));
  const result = await writeBooking(input, { proof, sender, calendar });
  if (result.kind === "limited") return tooManyBookings(result.limit);
  // The host turned the code on while this was on its way.
  if (result.kind === "code-needed") return createPublicBooking(input, { verificationCode, resendCode, sender });
  if (result.kind !== "created") return bookingVerificationResponse(result);
  return Response.json({ id: result.id, confirmationToken: result.confirmationToken }, { status: 201 });
}

async function writeBooking(input: NewBooking, publicChecks?: { proof?: BookingRecipientProof; sender: string | null; calendar: BookingCalendarSnapshot }) {
  const fallbackName = normalizeUserName(input.inviteeName);
  const fallbackEmail = normalizeEmail(input.inviteeEmail);
  if (!input.pollId && (fallbackName === null || fallbackEmail === null)) {
    throw new Error(invalidBookingDetailsMessage);
  }
  if (input.durationMinutes !== undefined) {
    if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 5 || input.durationMinutes > 480) {
      throw new Error(invalidBookingDetailsMessage);
    }
  }
  if (!input.bookingLinkId && !input.eventTypeId) throw new Error(invalidBookingDetailsMessage);

  const publicLink = input.publicLink;
  try {
    const result = await getDb().transaction((transaction) => runLockedBookingWrite(async () => {
      try {
        await lockBookingHost(transaction, input.hostId);
      } catch (error) {
        if (publicLink && error instanceof BookingNotFoundError) throw new RetiredPublicBookingLinkError();
        throw error;
      }
    }, publicLink ? {
      load: () => getPublicEvent(publicLink.username, publicLink.eventSlug, transaction),
      hostId: input.hostId,
      eventId: input.eventTypeId,
    } : null, async () => {
      let resolvedEventTypeId = input.eventTypeId ?? null;
    let meetingDuration: number;
    let chosenReminders = usualReminders;
    let broughtAllowed = false;
      let link: typeof bookingLink.$inferSelect | null = null;
      if (input.bookingLinkId) {
        const [lockedLink] = await transaction
          .select()
          .from(bookingLink)
          .where(eq(bookingLink.id, input.bookingLinkId))
          .for("update");
        if (!lockedLink || lockedLink.hostId !== input.hostId) throw new BookingLinkNotFoundError();
        if (lockedLink.status === "used") throw new BookingLinkAlreadyUsedError();
        if (lockedLink.status !== "active") throw new BookingLinkUnavailableError();
        link = lockedLink;

        if (lockedLink.kind === "event_type") {
          if (!lockedLink.eventTypeId || (input.eventTypeId && input.eventTypeId !== lockedLink.eventTypeId)) {
            throw new StaleBookingDetailsError();
          }
          resolvedEventTypeId = lockedLink.eventTypeId;
          const lockedEvent = await lockEventForBooking(transaction, input.hostId, resolvedEventTypeId);
          if (!lockedEvent.active) throw new StaleBookingDetailsError();
          if (lockedEvent.requireEmailCode && !publicChecks?.proof) return { kind: "code-needed" as const };
          meetingDuration = lockedEvent.durationMinutes;
          chosenReminders = lockedEvent.reminders;
          broughtAllowed = lockedEvent.bringsOthers;
        } else {
          if (!lockedLink.durationMinutes || !lockedLink.proposedStarts) throw new BookingLinkUnavailableError();
          if (!lockedLink.proposedStarts.some((start) => start.getTime() === input.startUtc.getTime())) {
            throw new StaleBookingDetailsError();
          }
          resolvedEventTypeId = null;
          meetingDuration = lockedLink.durationMinutes;
        }
      } else {
        if (!resolvedEventTypeId) throw new Error(invalidBookingDetailsMessage);
        const lockedEvent = await lockEventForBooking(transaction, input.hostId, resolvedEventTypeId);
        if (!lockedEvent.active && !input.pollId) throw new StaleBookingDetailsError();
        if (publicChecks && lockedEvent.requireEmailCode && !publicChecks.proof) return { kind: "code-needed" as const };
        meetingDuration = input.durationMinutes ?? lockedEvent.durationMinutes;
        if (!input.pollId) { chosenReminders = lockedEvent.reminders; broughtAllowed = lockedEvent.bringsOthers; }
      }

    if (input.brought?.length && (!broughtAllowed || !publicChecks?.proof)) throw new BroughtError(notWithOthersMessage);
    const endUtc = new Date(input.startUtc.getTime() + meetingDuration * 60_000);
    if (endUtc.getTime() !== input.endUtc.getTime()) throw new StaleBookingDetailsError();

    let inviteeName = fallbackName;
    let inviteeEmail = fallbackEmail;
    let inviteeTimezone = input.inviteeTimezone;
    // Nobody proved this address, so its emails come out of the daily allowance.
    let limitNotifications = !!publicChecks && !publicChecks.proof;
    let attendees = input.attendees;
    let voters: string[] = [];
    if (input.pollId) {
      const [lockedPoll] = await transaction.select().from(poll).where(eq(poll.id, input.pollId)).for("update");
      if (!lockedPoll || lockedPoll.hostId !== input.hostId) throw new Error("Poll not found.");
      if (lockedPoll.status !== "open") throw new Error(pollNotOpenMessage);
      if (lockedPoll.durationMinutes !== meetingDuration) throw new Error(invalidBookingDetailsMessage);
      const [pollOptionRow] = await transaction
        .select({ id: pollOption.id })
        .from(pollOption)
        .where(and(eq(pollOption.pollId, lockedPoll.id), eq(pollOption.startUtc, input.startUtc)))
        .limit(1);
      if (!pollOptionRow) throw new Error(invalidBookingDetailsMessage);
      if (input.startUtc.getTime() <= Date.now()) throw new StaleBookingDetailsError();

      // Read under the same poll lock as voting so finalization includes any
      // ballot accepted before it acquired the lock.
      const { ballots } = await getPollBallots(lockedPoll.id, transaction);
      voters = ballots.flatMap(({ email }) => normalizeEmail(email) ?? []);
      const participants = new Map<string, Attendee>();
      for (const attendee of [...ballots, ...(attendees ?? [])]) {
        const name = normalizeUserName(attendee.name);
        const email = normalizeEmail(attendee.email);
        if (name === null || email === null) throw new Error(invalidBookingDetailsMessage);
        if (!participants.has(email)) participants.set(email, { name, email, timezone: attendee.timezone ?? null });
      }
      attendees = [...participants.values()];
      const primary = attendees.shift();
      if (primary) {
        inviteeTimezone = primary.timezone ?? input.inviteeTimezone;
        inviteeName = primary.name;
        inviteeEmail = primary.email;
        limitNotifications = ballots.length === 0 && primary.email !== fallbackEmail;
      }
    }
    if (inviteeName === null || inviteeEmail === null) throw new Error(invalidBookingDetailsMessage);

    // A poll or fixed times belong to no event type, so they follow the usual rules.
    const { rules, usual } = await getSchedule(input.hostId, input.pollId ? null : resolvedEventTypeId, transaction);
    if (link && input.startUtc.getTime() < Date.now() + rules.minimumNoticeHours * 3_600_000) {
      throw new StaleBookingDetailsError();
    }

    const candidateInterval = bufferedInterval(input.startUtc, endUtc, rules);
    const taken = await takenTimes(input.hostId, candidateInterval.start, candidateInterval.end, usual, transaction);
    if (taken.some((meeting) => intervalsOverlap(candidateInterval, meeting))) throw new SlotTakenError();

    if (resolvedEventTypeId && !input.pollId) {
      const [host] = await transaction
        .select({ timezone: user.timezone })
        .from(user)
        .where(eq(user.id, input.hostId))
        .limit(1);
      if (!host || !isIanaTimezone(host.timezone) || !isIanaTimezone(input.inviteeTimezone)) {
        throw new StaleBookingDetailsError();
      }
      const slots = await getAvailableSlots({
        hostId: input.hostId,
        eventTypeId: resolvedEventTypeId,
        hostTimezone: host.timezone,
        durationMinutes: meetingDuration,
        date: getDateInTimezone(input.startUtc, input.inviteeTimezone),
        timezone: input.inviteeTimezone,
        executor: transaction,
      });
      if (!slots.some((slot) => slot.getTime() === input.startUtc.getTime())) throw new StaleBookingDetailsError();
    }

    if (link?.kind === "one_off") {
      const [host] = await transaction
        .select({ timezone: user.timezone })
        .from(user)
        .where(eq(user.id, input.hostId))
        .limit(1);
      if (!host || !isIanaTimezone(host.timezone)) throw new StaleBookingDetailsError();
      const slots = await getAvailableProposedStarts({
        hostId: input.hostId,
        hostTimezone: host.timezone,
        durationMinutes: meetingDuration,
        starts: [input.startUtc],
        executor: transaction,
      });
      if (!slots.some((slot) => slot.getTime() === input.startUtc.getTime())) throw new StaleBookingDetailsError();
    }

    if (publicLink || link) {
      if (!publicChecks) throw new Error(invalidBookingDetailsMessage);
      const { proof, sender, calendar } = publicChecks;
      await requireCurrentBookingCalendar(transaction, input.hostId, candidateInterval, calendar);
      if (calendar.busy.some(entry => intervalsOverlap(candidateInterval, entry))) throw new SlotTakenError();
      if (proof) {
        if (!await consumeBookingRecipient(transaction, proof)) return { kind: "invalid" as const };
      // A personal link works once, so it cannot be used for a flood.
      } else if (!link) {
        const limit = await reserveOpenBooking(transaction, { hostId: input.hostId, email: inviteeEmail, sender });
        if (limit) return { kind: "limited" as const, limit };
      }
    } else {
      await checkCalendarConflict(transaction, input.hostId, candidateInterval);
    }

    const id = crypto.randomUUID();
    const confirmationToken = randomBytes(24).toString("base64url");
    await transaction.insert(booking).values({
      id,
      hostId: input.hostId,
      eventTypeId: resolvedEventTypeId,
      bookingLinkId: input.bookingLinkId ?? null,
      inviteeName,
      inviteeEmail,
      inviteeTimezone,
      limitNotifications,
      startUtc: input.startUtc,
      endUtc,
      status: "active",
      confirmationToken,
      location: input.location,
      pollId: input.pollId ?? null,
      reminders: chosenReminders,
    });

    if (input.answers.length > 0) {
      await transaction.insert(bookingAnswer).values(
        input.answers.map((answer, index) => ({
          id: crypto.randomUUID(),
          bookingId: id,
          questionLabel: answer.questionLabel,
          answer: answer.answer,
          position: index,
        })),
      );
    }

    await upsertBookingContact(transaction, input.hostId, inviteeName, inviteeEmail);

    if (attendees && attendees.length > 0) {
      const normalizedAttendees: Attendee[] = [];
      const emails = new Set<string>();
      for (const attendee of attendees) {
        const name = normalizeUserName(attendee.name);
        const email = normalizeEmail(attendee.email);
        if (name === null || email === null || emails.has(email)) throw new Error(invalidAttendeeMessage);
        emails.add(email);
        normalizedAttendees.push({ name, email, timezone: attendee.timezone });
      }
      await transaction.insert(bookingAttendee).values(
        normalizedAttendees.map((attendee, index) => ({
          id: crypto.randomUUID(),
          bookingId: id,
          name: attendee.name,
          email: attendee.email,
          timezone: attendee.timezone ?? null,
          position: index,
        })),
      );
      for (const attendee of normalizedAttendees) {
        await upsertBookingContact(transaction, input.hostId, attendee.name, attendee.email);
      }
    }

    await insertBrought(transaction, id, input.brought ?? []);

    if (input.pollId) {
      await transaction
        .update(poll)
        .set({ status: "closed", updatedAt: new Date() })
        .where(and(eq(poll.id, input.pollId), eq(poll.status, "open")));
    }

    if (link) {
      const [usedLink] = await transaction
        .update(bookingLink)
        .set({ status: "used" })
        .where(and(eq(bookingLink.id, link.id), eq(bookingLink.status, "active")))
        .returning({ id: bookingLink.id });
      if (!usedLink) throw new BookingLinkAlreadyUsedError();
    }

    const deliveryIds = await queueBookingEmails(transaction, id, "confirmed", voters);
    return { kind: "created" as const, id, confirmationToken, deliveryIds };
    }));
    if (result.kind === "created") {
      await deliverBookingEmails(result.deliveryIds);
      await reconcileSavedBookingReminder(result.id);
    }
    return result;
  } catch (error) {
    if (isUniqueViolation(error, "booking_bookingLinkId_unique")) throw new BookingLinkAlreadyUsedError();
    await recordCalendarFailure(error);
    throw error;
  }
}

type BookingActionSelector =
  | { kind: "host"; hostId: string; bookingId: string; /** The colleague who does it for the host. */ by?: string }
  | { kind: "invitee"; confirmationToken: string };

type BookingTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

async function getLockedBooking(transaction: BookingTransaction, selector: BookingActionSelector) {
  const condition = selector.kind === "host"
    ? and(eq(booking.id, selector.bookingId), eq(booking.hostId, selector.hostId))
    : eq(booking.confirmationToken, selector.confirmationToken);
  const [owner] = await transaction.select({ hostId: booking.hostId }).from(booking).where(condition);
  if (!owner) throw new BookingNotFoundError();
  await lockBookingHost(transaction, owner.hostId);
  const [record] = await transaction.select().from(booking).where(condition).for("update");
  if (!record) throw new BookingNotFoundError();
  // A colleague got the meeting while this waited, so the wrong host is locked.
  if (record.hostId !== owner.hostId) throw new BookingNotAvailableError();
  return record;
}

async function lockEventForBooking(
  transaction: BookingTransaction,
  hostId: string,
  eventTypeId: string,
) {
  const [event] = await transaction
    .select({ id: eventType.id, userId: eventType.userId, active: eventType.active, durationMinutes: eventType.durationMinutes, requireEmailCode: eventType.requireEmailCode, bringsOthers: eventType.bringsOthers, reminders: eventType.reminders })
    .from(eventType)
    .where(and(eq(eventType.id, eventTypeId), eq(eventType.userId, hostId)))
    .for("update");
  if (!event) throw new BookingNotFoundError();
  return event;
}

async function checkCalendarConflict(transaction: BookingTransaction, hostId: string, interval: { start: Date; end: Date }) {
  const busy = await googleBusyTimes(hostId, interval.start, interval.end, transaction);
  if (busy.some((entry) => intervalsOverlap(interval, entry))) throw new SlotTakenError();
}

async function lockBookingHost(transaction: BookingTransaction, hostId: string) {
  // An event row only protects one page. Serialize every time-changing write for this host.
  const [host] = await transaction.select({ id: user.id }).from(user)
    .where(eq(user.id, hostId)).for("no key update");
  if (!host) throw new BookingNotFoundError();
}

async function cancelBooking(selector: BookingActionSelector, actor: "host" | "invitee", reasonValue: unknown) {
  const validatedReason = validateCancellationReason(reasonValue);
  if (!validatedReason.ok) throw new Error(validatedReason.error);

  const result = await getDb().transaction(async (transaction) => {
    const existing = await getLockedBooking(transaction, selector);
    const now = new Date();
    if (existing.status !== "active" || existing.startUtc.getTime() <= now.getTime()) {
      throw new BookingNotAvailableError();
    }

    const [cancelled] = await transaction
      .update(booking)
      .set({
        status: "cancelled",
        cancelledAt: now,
        cancellationActor: actor,
        cancellationReason: validatedReason.value,
        updatedAt: now,
      })
      .where(and(eq(booking.id, existing.id), eq(booking.status, "active"), gt(booking.startUtc, now)))
      .returning({ id: booking.id });
    if (!cancelled) throw new BookingNotAvailableError();
    const deliveryIds = await queueBookingEmails(transaction, cancelled.id, "cancelled", undefined, undefined, selector.kind === "host" ? selector.by : undefined);
    return { cancelled, deliveryIds };
  });
  await deliverBookingEmails(result.deliveryIds);
  await reconcileSavedBookingReminder(result.cancelled.id);
  return result.cancelled;
}

export function cancelBookingAsHost(input: { hostId: string; bookingId: string; by?: string; reason?: unknown }) {
  return cancelBooking({ kind: "host", hostId: input.hostId, bookingId: input.bookingId, by: input.by }, "host", input.reason);
}

export function cancelBookingByConfirmationToken(input: { confirmationToken: string; reason?: unknown }) {
  return cancelBooking({ kind: "invitee", confirmationToken: input.confirmationToken }, "invitee", input.reason);
}

async function rescheduleBooking(selector: BookingActionSelector, startUtc: Date) {
  if (!(startUtc instanceof Date) || !Number.isFinite(startUtc.getTime())) throw new StaleBookingDetailsError();

  const result = await getDb().transaction(async (transaction) => {
    const existing = await getLockedBooking(transaction, selector);
    const now = new Date();
    if (existing.status !== "active" || existing.startUtc.getTime() <= now.getTime()) {
      throw new BookingNotAvailableError();
    }
    if (existing.bookingLinkId) {
      const [link] = await transaction
        .select({ kind: bookingLink.kind })
        .from(bookingLink)
        .where(eq(bookingLink.id, existing.bookingLinkId))
        .limit(1);
      if (link?.kind === "one_off") throw new OneOffBookingCannotRescheduleError();
    }
    if (!existing.eventTypeId) throw new BookingNotAvailableError();
    if (startUtc.getTime() <= now.getTime()) throw new StaleBookingDetailsError();
    if (existing.startUtc.getTime() === startUtc.getTime()) throw new StaleBookingDetailsError();

    const durationMinutes = (existing.endUtc.getTime() - existing.startUtc.getTime()) / 60_000;
    const [host] = await transaction
      .select({ timezone: user.timezone })
      .from(user)
      .where(eq(user.id, existing.hostId))
      .limit(1);
    if (!host || !isIanaTimezone(host.timezone) || !isIanaTimezone(existing.inviteeTimezone)) {
      throw new StaleBookingDetailsError();
    }

    const endUtc = new Date(startUtc.getTime() + durationMinutes * 60_000);
    const eventTypeId = existing.pollId ? null : existing.eventTypeId;
    const slots = await getAvailableSlots({
      hostId: existing.hostId,
      eventTypeId,
      hostTimezone: host.timezone,
      durationMinutes,
      date: getDateInTimezone(startUtc, existing.inviteeTimezone),
      timezone: existing.inviteeTimezone,
      executor: transaction,
      excludeBookingId: existing.id,
      applySchedulingLimits: existing.pollId === null,
    });
    if (!slots.some((slot) => slot.getTime() === startUtc.getTime())) throw new StaleBookingDetailsError();

    const { rules } = await getSchedule(existing.hostId, eventTypeId, transaction);
    await checkCalendarConflict(transaction, existing.hostId, bufferedInterval(startUtc, endUtc, rules));

    const history = Array.isArray(existing.rescheduleHistory) ? existing.rescheduleHistory : [];
    // Every move sends emails, so a guest cannot repeat it without end.
    if (selector.kind === "invitee" && history.length >= 10) throw new TooManyMovesError();
    const [updated] = await transaction
      .update(booking)
      .set({
        startUtc,
        endUtc,
        rescheduleHistory: [...history, { startUtc: existing.startUtc.toISOString(), endUtc: existing.endUtc.toISOString() }],
        updatedAt: new Date(),
      })
      .where(and(eq(booking.id, existing.id), eq(booking.status, "active"), gt(booking.startUtc, now)))
      .returning({ id: booking.id });
    if (!updated) throw new BookingNotAvailableError();

    await upsertBookingContact(transaction, existing.hostId, existing.inviteeName, existing.inviteeEmail);
    const deliveryIds = await queueBookingEmails(transaction, updated.id, "rescheduled", undefined, undefined, selector.kind === "host" ? selector.by : undefined);
    return { updated, deliveryIds };
  }).catch(async (error: unknown) => {
    await recordCalendarFailure(error);
    throw error;
  });
  await deliverBookingEmails(result.deliveryIds);
  await reconcileSavedBookingReminder(result.updated.id);
  return result.updated;
}

/** For one meeting. Everybody in it gets an email, unless the place is the same as before. */
export async function changeBookingPlace({ hostId, bookingId, by, place }: { hostId: string; bookingId: string; by?: string; place: string | null }) {
  const deliveryIds = await getDb().transaction(async (transaction) => {
    const existing = await getLockedBooking(transaction, { kind: "host", hostId, bookingId });
    if (existing.status !== "active" || existing.startUtc.getTime() <= Date.now()) throw new BookingNotAvailableError();
    const [meeting] = await transaction.select(meetingFields).from(booking)
      .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
      .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
      .leftJoin(poll, eq(booking.pollId, poll.id)).where(eq(booking.id, existing.id));
    if (meetingLocation(meeting) === place) return [];
    await transaction.update(booking).set({ location: place ?? "", placeChanges: existing.placeChanges + 1, updatedAt: new Date() }).where(eq(booking.id, existing.id));
    return queueBookingEmails(transaction, existing.id, "place", undefined, undefined, by);
  });
  await deliverBookingEmails(deliveryIds);
  if (deliveryIds.length) await reconcileSavedBookingReminder(bookingId);
}

export function rescheduleBookingAsHost(input: { hostId: string; bookingId: string; by?: string; startUtc: Date }) {
  return rescheduleBooking({ kind: "host", hostId: input.hostId, bookingId: input.bookingId, by: input.by }, input.startUtc);
}

export function rescheduleBookingByConfirmationToken(input: { confirmationToken: string; startUtc: Date }) {
  return rescheduleBooking({ kind: "invitee", confirmationToken: input.confirmationToken }, input.startUtc);
}

/** Later, on the guest's own page. Everybody else keeps what they know, so only the new people get an email. */
export async function bringOthers({ confirmationToken, emails, verificationCode, resendCode = false }: { confirmationToken: string; emails: string[]; verificationCode?: unknown; resendCode?: boolean }): Promise<Response> {
  const [record] = await getDb().select({ hostId: booking.hostId, email: booking.inviteeEmail, unproven: booking.limitNotifications, status: booking.status, start: booking.startUtc, allowed: eventType.bringsOthers, pollId: booking.pollId })
    .from(booking).leftJoin(eventType, eq(booking.eventTypeId, eventType.id)).where(eq(booking.confirmationToken, confirmationToken));
  if (!record) throw new BookingNotFoundError();
  if (record.status !== "active" || record.start.getTime() <= Date.now()) throw new BookingNotAvailableError();
  if (!record.allowed || record.pollId || !bookingEmailConfigured()) throw new BroughtError("You can’t bring others to this meeting.", 409);
  let proof: BookingRecipientProof | undefined;
  if (record.unproven) {
    const recipient = await prepareBookingRecipient(record.hostId, record.email, verificationCode, resendCode);
    if (recipient.kind !== "verified") return bookingVerificationResponse(recipient);
    proof = recipient.proof;
  }
  const deliveryIds = await getDb().transaction(async (transaction) => {
    const existing = await getLockedBooking(transaction, { kind: "invitee", confirmationToken });
    if (existing.status !== "active" || existing.startUtc.getTime() <= Date.now()) throw new BookingNotAvailableError();
    if (existing.limitNotifications) {
      if (!proof || !await consumeBookingRecipient(transaction, proof)) return null;
      await transaction.update(booking).set({ limitNotifications: false }).where(eq(booking.id, existing.id));
    }
    await insertBrought(transaction, existing.id, emails);
    return queueBookingEmails(transaction, existing.id, "confirmed", [], emails);
  });
  if (!deliveryIds) return bookingVerificationResponse({ kind: "invalid" });
  await deliverBookingEmails(deliveryIds);
  return Response.json({ ok: true });
}

/** The guest takes somebody off. That person gets nothing more. */
export async function removeBrought(confirmationToken: string, email: string) {
  await getDb().transaction(async (transaction) => {
    const existing = await getLockedBooking(transaction, { kind: "invitee", confirmationToken });
    if (existing.status !== "active" || existing.startUtc.getTime() <= Date.now()) throw new BookingNotAvailableError();
    await deleteBrought(transaction, existing.id, { email });
  });
}

/** Somebody the guest brought takes themselves off. */
export async function leaveAsBrought(token: string) {
  const [record] = await getDb().select({ confirmationToken: booking.confirmationToken }).from(bookingAttendee).innerJoin(booking, eq(booking.id, bookingAttendee.bookingId)).where(eq(bookingAttendee.token, token));
  if (!record) return false;
  return getDb().transaction(async (transaction) => deleteBrought(transaction, (await getLockedBooking(transaction, { kind: "invitee", ...record })).id, { token }));
}
