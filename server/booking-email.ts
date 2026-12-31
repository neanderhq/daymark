import { and, asc, count, desc, eq, inArray, lte } from "drizzle-orm";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { emailHtml, emailText, meetingTime } from "../lambda/email-layout.mjs";
import { reminderReservationId, reserveBookingNotifications } from "./booking-notification-budget";
import { pendingReminderTime, reminderConfigured } from "./booking-reminders";
import { getDb, type DbTransaction } from "./db";
import { providerEndpoint } from "./provider-endpoints";
import { calendarFile } from "./calendar-file";
import { bookingRevision, meetingFields, meetingLocation, meetingTitle } from "./meeting-details";
import { booking, bookingAnswer, bookingAttendee, bookingEmail, bookingLink, eventType, poll, pollVote, user, type BookingEmailAudience } from "./schema";

const sendLabels = { confirmed: "Booking confirmed", rescheduled: "Booking rescheduled", place: "New place for your meeting", handed: "Your meeting is now with", cancelled: "Booking cancelled", left: "Booking cancelled" };
const hostLabels = { confirmed: "New booking", rescheduled: "Booking moved", place: "Place changed", handed: "", cancelled: "Booking cancelled", left: "" };
/** Somebody left. Every guest has to know, so these emails don't count against the daily allowance, and the hosts hear about it in one email. */
const aboutLeaving = (kind: string) => kind === "handed" || kind === "left";

export function bookingEmailConfigured(): boolean {
  return Boolean(process.env.AWS_REGION && process.env.NEANDER_EMAIL_FROM && process.env.AWS_SES_CONFIGURATION_SET && process.env.DAYMARK_APP_URL);
}

function bookingMailClient() {
  const endpoint = providerEndpoint("", "/ses");
  return new SESv2Client({ region: process.env.AWS_REGION, maxAttempts: 1, ...(endpoint ? { endpoint } : {}) });
}

export function sendBookingVerificationEmail(recipient: string, code: string) {
  const title = "Enter it on the booking page within 10 minutes. Then your meeting is booked.";
  const note = "If you did not ask for this code, you can ignore this email.";
  return sendSecurityEmail(recipient, "Verify your email for Neander Meeting Booking", {
    text: ["Neander Meeting Booking booking code: " + code, title, note].join("\n"),
    html: emailHtml({ heading: "Your booking code", title, code, rows: [], note, action: null }),
  });
}

export async function sendSecurityEmail(recipient: string, subject: string, { text, html }: { text: string; html?: string }) {
  const client = bookingMailClient();
  try {
    const sent = await client.send(new SendEmailCommand({
      FromEmailAddress: process.env.NEANDER_EMAIL_FROM,
      ConfigurationSetName: process.env.AWS_SES_CONFIGURATION_SET,
      Destination: { ToAddresses: [recipient] },
      Content: { Simple: {
        Subject: { Data: subject, Charset: "UTF-8" },
        Body: { Text: { Data: text, Charset: "UTF-8" }, ...(html ? { Html: { Data: html, Charset: "UTF-8" } } : {}) },
      } },
    }), { abortSignal: AbortSignal.timeout(10_000) });
    return sent.MessageId ? "accepted" : "unknown";
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
    if (status === 429) return "throttled";
    if (status && status >= 400 && status < 500 && status !== 408) return "rejected";
    return "unknown";
  } finally {
    client.destroy();
  }
}

type EmailRecipient = {
  audience: BookingEmailAudience; email: string; timezone: string; counterpart: string;
};

/** Queues one message for everybody in the meeting: the guest, the host and a poll's other attendees. */
export async function queueBookingEmails(transaction: DbTransaction, bookingId: string, kind: keyof typeof sendLabels, knownVoters?: string[]) {
  const [record] = await transaction.select({
    recipient: booking.inviteeEmail, guestName: booking.inviteeName, timezone: booking.inviteeTimezone,
    start: booking.startUtc, end: booking.endUtc, updatedAt: booking.updatedAt,
    hostId: booking.hostId, limitNotifications: booking.limitNotifications,
    token: booking.confirmationToken, history: booking.rescheduleHistory, placeChanges: booking.placeChanges, linkKind: bookingLink.kind,
    actor: booking.cancellationActor, reason: booking.cancellationReason,
    pollId: booking.pollId, pollToken: poll.token, ...meetingFields,
    hostName: user.name, hostEmail: user.email, hostTimezone: user.timezone, hostWantsEmail: user.bookingEmails, hostUnconfirmed: user.emailUnconfirmed,
  }).from(booking).innerJoin(user, eq(booking.hostId, user.id))
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .leftJoin(poll, eq(booking.pollId, poll.id)).where(eq(booking.id, bookingId));
  const attendees = await transaction.select({ name: bookingAttendee.name, email: bookingAttendee.email, timezone: bookingAttendee.timezone })
    .from(bookingAttendee).where(eq(bookingAttendee.bookingId, bookingId)).orderBy(asc(bookingAttendee.position));
  // Only a vote proves an attendee's mailbox. Addresses the host typed in share the unverified allowance.
  const voters = new Set(knownVoters ?? (attendees.length && record.pollId ? (await transaction.select({ email: pollVote.email }).from(pollVote)
    .where(and(eq(pollVote.pollId, record.pollId), inArray(pollVote.email, attendees.map(({ email }) => email))))).map(({ email }) => email) : []));
  const answers = kind === "confirmed" ? await transaction.select({ label: bookingAnswer.questionLabel, value: bookingAnswer.answer })
    .from(bookingAnswer).where(eq(bookingAnswer.bookingId, bookingId)).orderBy(asc(bookingAnswer.position)) : [];

  const guestName = plainWords(record.guestName) ?? "";
  const hostEmail = record.hostEmail.toLowerCase();
  const recipients: EmailRecipient[] = [
    { audience: "guest", email: record.recipient, timezone: record.timezone, counterpart: record.hostName },
    ...attendees.map(({ email, timezone }): EmailRecipient => ({
      audience: voters.has(email) || email === hostEmail ? "voter" : "added",
      email, timezone: timezone ?? record.hostTimezone, counterpart: record.hostName,
    })),
  ];
  if (record.hostWantsEmail && !record.hostUnconfirmed && !aboutLeaving(kind) && !recipients.some(({ email }) => email === hostEmail)) {
    recipients.push({ audience: "host", email: hostEmail, timezone: record.hostTimezone, counterpart: guestName });
  }

  const title = meetingTitle(record);
  const location = meetingLocation(record);
  const origin = process.env.DAYMARK_APP_URL, cancelled = kind === "cancelled" || kind === "left";
  const revision = bookingRevision({ ...record, cancelled });
  const others = attendees.length === 0 ? "" : attendees.length === 1 ? " and 1 other" : ` and ${attendees.length} others`;
  const before = kind === "rescheduled" ? record.history.at(-1) : undefined;
  await transaction.update(bookingEmail).set({ status: "superseded" }).where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.status, "pending")));
  const emailConfigured = bookingEmailConfigured();
  const queued: (typeof bookingEmail.$inferInsert)[] = [];

  for (const recipient of recipients) {
    const id = crypto.randomUUID();
    const forHost = recipient.audience === "host";
    const heading = forHost ? hostLabels[kind] : kind === "handed" ? `${sendLabels.handed} ${record.hostName}` : sendLabels[kind];
    const [path, label] = forHost ? ["/dashboard/bookings/" + bookingId, "Open the booking"]
      : record.pollToken ? ["/polls/" + record.pollToken, "View poll result"]
        : ["/booking/" + record.token, cancelled ? "Open your booking" : record.linkKind === "one_off" ? "View or cancel your booking" : "View, change or cancel your booking"];
    const byGuest = record.actor !== "host";
    const cancelledBy = !byGuest ? record.hostName : recipient.audience === "guest" ? "You" : guestName;
    // What a guest typed goes to the host. Nobody proved the guest's address, so it is never mailed there.
    const reason = !byGuest || forHost ? record.reason : recipient.audience === "guest" ? null : plainWords(record.reason);
    const message = {
      heading, title,
      rows: [
        { label: "When", value: meetingTime(record.start, record.end, recipient.timezone) },
        ...(before ? [{ label: "Before", value: meetingTime(new Date(before.startUtc), new Date(before.endUtc), recipient.timezone) }] : []),
        { label: "With", value: forHost ? `${guestName} (${record.recipient})${others}` : recipient.counterpart },
        ...(cancelled ? [] : [{ label: "Where", value: location ?? (forHost ? "No place set" : `Not set yet. ${record.hostName} will let you know.`) }]),
        ...(cancelled ? [{ label: "Cancelled by", value: cancelledBy }] : []),
        ...(cancelled && reason ? [{ label: "Reason", value: reason }] : []),
        ...(forHost ? answers.map(({ label, value }) => ({ label, value: value.length > 500 ? value.slice(0, 500) + "… (open the booking to read all of it)" : value })) : []),
      ],
      ...(kind === "handed" ? { note: "The time stays the same. The attached file updates the meeting in calendars that support it." } : {}),
      ...(cancelled ? { note: "The attached file takes the meeting out of calendars that support it. If you still see it in yours, delete it there." } : {}),
      action: origin ? { label, url: new URL(path, origin).href } : null,
    };
    // Only the guest gets a reminder, so only the guest's message reserves one.
    const scheduledFor = recipient.audience === "guest" && !cancelled && reminderConfigured() ? pendingReminderTime(record.start) : null;
    const allowed = !isLimited(recipient.audience, record.limitNotifications) || await reserveBookingNotifications(
      transaction, { hostId: record.hostId, recipient: recipient.email, pool: pool(recipient.audience, record.pollId) }, [
        ...(emailConfigured && !aboutLeaving(kind) ? [{ id: reservationId(recipient.audience, record.pollId, id) }] : []),
        ...(scheduledFor ? [{ id: reminderReservationId(id), scheduledFor }] : []),
      ],
    );
    queued.push({
      id, bookingId, kind, revision, audience: recipient.audience, recipient: recipient.email,
      status: !allowed && !aboutLeaving(kind) ? "limited" : emailConfigured ? "pending" : "unconfigured", sender: process.env.NEANDER_EMAIL_FROM,
      subject: heading.replace(/[\r\n]+/g, " ") + ": " + (title + (forHost ? " with " + guestName : "")).replace(/[\r\n]+/g, " "),
      message: emailText(message), htmlMessage: emailHtml(message),
      calendarFile: calendarFile({
        id: bookingId, start: record.start, end: record.end, stamp: record.updatedAt, revision,
        name: forHost ? `${title} with ${guestName}` : title, location, cancelled,
      }),
    });
  }
  await transaction.insert(bookingEmail).values(queued);
  return queued.map(({ id }) => id);
}

/** Guest's words for somebody else's mailbox: short and without links. */
function plainWords(value: string | null) {
  return value && value.replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/gi, "[link removed]").slice(0, 200);
}

const pool = (audience: BookingEmailAudience, pollId: string | null) => audience === "guest" && !pollId ? "guest" : "added";
const reservationId = (audience: BookingEmailAudience, pollId: string | null, id: string) => pool(audience, pollId) === "guest" ? "guest:" + id : id;

function isLimited(audience: BookingEmailAudience, guestLimited: boolean) {
  return audience === "added" || (audience === "guest" && guestLimited);
}

/** The booking is already saved, so a failed message must never fail the request. */
export async function deliverBookingEmails(ids: string[]) {
  if (!ids.length || !bookingEmailConfigured()) return;
  const client = bookingMailClient();
  try {
    for (let index = 0; index < ids.length; index += 10) {
      await Promise.all(ids.slice(index, index + 10).map((id) => deliverBookingEmail(client, id).catch(() => {
        console.error("Booking email could not be processed", { id });
      })));
    }
  } finally { client.destroy(); }
}

async function deliverBookingEmail(client: SESv2Client, id: string) {
  const database = getDb();
  const now = new Date();
  // SES SendEmail has no idempotency key. Claim before calling it; an unknown
  // outcome must not be resent automatically after a process exit or lost reply.
  const record = await database.transaction(async (transaction) => {
    const [candidate] = await transaction.select({
      email: bookingEmail, hostId: booking.hostId, pollId: booking.pollId, limitNotifications: booking.limitNotifications,
    }).from(bookingEmail).innerJoin(booking, eq(booking.id, bookingEmail.bookingId))
      .where(and(eq(bookingEmail.id, id), eq(bookingEmail.status, "pending"), lte(bookingEmail.nextAttemptAt, now)))
      .for("update", { of: bookingEmail });
    if (!candidate?.email.sender) return;
    const { email, hostId, pollId } = candidate;
    const limitNotifications = !aboutLeaving(email.kind) && isLimited(email.audience, candidate.limitNotifications);
    // Refresh a delayed first attempt and charge every explicit provider retry separately.
    const allowed = !limitNotifications || await reserveBookingNotifications(
      transaction, { hostId, recipient: email.recipient, pool: pool(email.audience, pollId) },
      [{ id: reservationId(email.audience, pollId, email.firstAttemptAt ? crypto.randomUUID() : id) }],
    );
    await transaction.update(bookingEmail)
      .set(allowed ? { status: "unknown", firstAttemptAt: email.firstAttemptAt ?? now } : { status: "limited" })
      .where(eq(bookingEmail.id, id));
    if (allowed) return email;
  });
  if (!record?.sender) return;
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: record.sender, ConfigurationSetName: process.env.AWS_SES_CONFIGURATION_SET,
      Destination: { ToAddresses: [record.recipient] },
      Content: { Simple: { Subject: { Data: record.subject, Charset: "UTF-8" }, Body: {
        Text: { Data: record.message, Charset: "UTF-8" },
        // Pre-migration rows retain the original send payload, including any retry.
        ...(record.htmlMessage === null ? {} : { Html: { Data: record.htmlMessage, Charset: "UTF-8" } }),
      }, ...(record.calendarFile === null ? {} : { Attachments: [{
        FileName: "meeting.ics", ContentType: "text/calendar; charset=utf-8", ContentDisposition: "ATTACHMENT" as const,
        ContentTransferEncoding: "BASE64" as const, RawContent: Buffer.from(record.calendarFile),
      }] }) } },
    }), { abortSignal: AbortSignal.timeout(10_000) });
    if (result.MessageId) await database.update(bookingEmail).set({ status: "accepted" }).where(eq(bookingEmail.id, id));
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status && status >= 400 && status < 500) {
      await database.update(bookingEmail).set({
        status: status === 429 ? "pending" : "failed", nextAttemptAt: new Date(now.getTime() + 30_000),
      }).where(eq(bookingEmail.id, id));
    }
  }
}

export async function bookingEmailStatus(bookingId: string) {
  const [latest] = await getDb().select({ status: bookingEmail.status }).from(bookingEmail)
    .where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.audience, "guest"))).orderBy(desc(bookingEmail.revision)).limit(1);
  return latest?.status;
}

/** Who the latest message went to and how that ended, for the host. */
export async function bookingEmailDelivery(bookingId: string) {
  const rows = await getDb().select({ audience: bookingEmail.audience, recipient: bookingEmail.recipient, status: bookingEmail.status, revision: bookingEmail.revision })
    .from(bookingEmail).where(eq(bookingEmail.bookingId, bookingId)).orderBy(desc(bookingEmail.revision), asc(bookingEmail.recipient));
  return rows.filter(({ revision }) => revision === rows[0].revision);
}

/** Emails of the whole workspace that still wait. Only how many: whose they are stays private. */
export async function pendingBookingEmails(workspaceId: string) {
  const [row] = await getDb().select({ pending: count() }).from(bookingEmail).innerJoin(booking, eq(bookingEmail.bookingId, booking.id)).innerJoin(user, eq(user.id, booking.hostId))
    .where(and(eq(user.workspaceId, workspaceId), eq(bookingEmail.status, "pending")));
  return row.pending;
}

export async function retryBookingEmails(workspaceId: string) {
  const rows = await getDb().select({ id: bookingEmail.id }).from(bookingEmail).innerJoin(booking, eq(bookingEmail.bookingId, booking.id)).innerJoin(user, eq(user.id, booking.hostId))
    .where(and(eq(user.workspaceId, workspaceId), eq(bookingEmail.status, "pending"), lte(bookingEmail.nextAttemptAt, new Date())))
    .orderBy(bookingEmail.nextAttemptAt).limit(5);
  await deliverBookingEmails(rows.map(({ id }) => id));
  return rows.length;
}
