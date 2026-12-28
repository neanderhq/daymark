import { and, count, desc, eq, lte } from "drizzle-orm";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { bookingEmailHtml } from "../lambda/email-layout.mjs";
import { reminderReservationId, reserveBookingNotifications } from "./booking-notification-budget";
import { pendingReminderTime, reminderConfigured } from "./booking-reminders";
import { getDb, type DbTransaction } from "./db";
import { providerEndpoint } from "./provider-endpoints";
import { booking, bookingEmail, bookingLink, eventType, poll } from "./schema";
import { formatInstant } from "./timezone";

const sendLabels = { confirmed: "Booking confirmed", rescheduled: "Booking rescheduled", cancelled: "Booking cancelled" };

export function bookingEmailConfigured(): boolean {
  return Boolean(process.env.AWS_REGION && process.env.NEANDER_EMAIL_FROM && process.env.AWS_SES_CONFIGURATION_SET && process.env.DAYMARK_APP_URL);
}

function bookingMailClient() {
  const endpoint = providerEndpoint("", "/ses");
  return new SESv2Client({ region: process.env.AWS_REGION, maxAttempts: 1, ...(endpoint ? { endpoint } : {}) });
}

export async function sendBookingVerificationEmail(recipient: string, code: string) {
  const client = bookingMailClient();
  try {
    const sent = await client.send(new SendEmailCommand({
      FromEmailAddress: process.env.NEANDER_EMAIL_FROM,
      ConfigurationSetName: process.env.AWS_SES_CONFIGURATION_SET,
      Destination: { ToAddresses: [recipient] },
      Content: { Simple: {
        Subject: { Data: "Verify your email for Neander Meeting Booking" },
        Body: { Text: { Data: [
          "Neander Meeting Booking booking code: " + code,
          "Enter this code on the booking page within 10 minutes to finish booking.",
          "If you did not request this code, you can ignore this message.",
        ].join("\n") } },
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

export async function queueBookingEmail(transaction: DbTransaction, bookingId: string, kind: keyof typeof sendLabels) {
  const [record] = await transaction.select({
    recipient: booking.inviteeEmail, timezone: booking.inviteeTimezone, start: booking.startUtc, end: booking.endUtc,
    hostId: booking.hostId, limitNotifications: booking.limitNotifications,
    token: booking.confirmationToken, history: booking.rescheduleHistory, title: eventType.name,
    pollTitle: poll.title, pollToken: poll.token, oneOffTitle: bookingLink.meetingName,
  }).from(booking).leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .leftJoin(poll, eq(booking.pollId, poll.id)).where(eq(booking.id, bookingId));
  const id = crypto.randomUUID();
  const title = record.pollTitle ?? record.oneOffTitle ?? record.title ?? "Meeting";
  const origin = process.env.DAYMARK_APP_URL;
  const recipientPath = record.pollToken ? "/polls/" + record.pollToken : "/booking/" + record.token;
  const receipt = origin ? new URL(recipientPath, origin).href : null;
  const action = receipt ? { label: record.pollToken ? "View poll result" : "Open your current booking receipt", url: receipt } : null;
  const heading = sendLabels[kind];
  const starts = formatInstant(record.start, record.timezone);
  const ends = formatInstant(record.end, record.timezone);
  const revision = record.history.length + (kind === "cancelled" ? 1 : 0);
  await transaction.update(bookingEmail).set({ status: "superseded" }).where(and(eq(bookingEmail.bookingId, bookingId), eq(bookingEmail.status, "pending")));
  const emailConfigured = bookingEmailConfigured();
  const scheduledFor = kind !== "cancelled" && reminderConfigured() ? pendingReminderTime(record.start) : null;
  const allowed = !record.limitNotifications || await reserveBookingNotifications(transaction, record, [
    ...(emailConfigured ? [{ id }] : []),
    ...(scheduledFor ? [{ id: reminderReservationId(id), scheduledFor }] : []),
  ]);
  await transaction.insert(bookingEmail).values({
    id, bookingId, kind, revision, recipient: record.recipient,
    status: !allowed ? "limited" : emailConfigured ? "pending" : "unconfigured", sender: process.env.NEANDER_EMAIL_FROM,
    subject: heading + ": " + title.replace(/[\r\n]+/g, " "),
    message: [heading + ". " + title,
      "Starts: " + starts,
      "Ends: " + ends,
      action ? action.label + ": " + action.url : "",
    ].join("\n"),
    htmlMessage: bookingEmailHtml({ heading, title, starts, ends, action }),
  });
  return id;
}

export async function deliverBookingEmail(id: string) {
  if (!bookingEmailConfigured()) return;
  const database = getDb();
  const now = new Date();
  // SES SendEmail has no idempotency key. Claim before calling it; an unknown
  // outcome must not be resent automatically after a process exit or lost reply.
  const record = await database.transaction(async (transaction) => {
    const [candidate] = await transaction.select({
      email: bookingEmail, hostId: booking.hostId, limitNotifications: booking.limitNotifications,
    }).from(bookingEmail).innerJoin(booking, eq(booking.id, bookingEmail.bookingId))
      .where(and(eq(bookingEmail.id, id), eq(bookingEmail.status, "pending"), lte(bookingEmail.nextAttemptAt, now)))
      .for("update", { of: bookingEmail });
    if (!candidate?.email.sender) return;
    const { email, hostId, limitNotifications } = candidate;
    // Refresh a delayed first attempt and charge every explicit provider retry separately.
    const allowed = !limitNotifications || await reserveBookingNotifications(
      transaction, { hostId, recipient: email.recipient }, [{ id: email.firstAttemptAt ? crypto.randomUUID() : id }],
    );
    await transaction.update(bookingEmail)
      .set(allowed ? { status: "unknown", firstAttemptAt: email.firstAttemptAt ?? now } : { status: "limited" })
      .where(eq(bookingEmail.id, id));
    if (allowed) return email;
  });
  if (!record?.sender) return;
  const client = bookingMailClient();
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: record.sender, ConfigurationSetName: process.env.AWS_SES_CONFIGURATION_SET,
      Destination: { ToAddresses: [record.recipient] },
      Content: { Simple: { Subject: { Data: record.subject, Charset: "UTF-8" }, Body: {
        Text: { Data: record.message, Charset: "UTF-8" },
        // Pre-migration rows retain the original send payload, including any retry.
        ...(record.htmlMessage === null ? {} : { Html: { Data: record.htmlMessage, Charset: "UTF-8" } }),
      } } },
    }));
    if (result.MessageId) await database.update(bookingEmail).set({ status: "accepted" }).where(eq(bookingEmail.id, id));
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status && status >= 400 && status < 500) {
      await database.update(bookingEmail).set({
        status: status === 429 ? "pending" : "failed", nextAttemptAt: new Date(now.getTime() + 30_000),
      }).where(eq(bookingEmail.id, id));
    }
  } finally { client.destroy(); }
}

export async function bookingEmailStatus(bookingId: string) {
  const [latest] = await getDb().select({ status: bookingEmail.status }).from(bookingEmail)
    .where(eq(bookingEmail.bookingId, bookingId)).orderBy(desc(bookingEmail.revision)).limit(1);
  return latest?.status;
}

export async function pendingBookingEmails(hostId: string) {
  const [row] = await getDb().select({ pending: count() }).from(bookingEmail).innerJoin(booking, eq(bookingEmail.bookingId, booking.id))
    .where(and(eq(booking.hostId, hostId), eq(bookingEmail.status, "pending")));
  return row.pending;
}

export async function retryBookingEmails(hostId: string) {
  const rows = await getDb().select({ id: bookingEmail.id }).from(bookingEmail).innerJoin(booking, eq(bookingEmail.bookingId, booking.id))
    .where(and(eq(booking.hostId, hostId), eq(bookingEmail.status, "pending"), lte(bookingEmail.nextAttemptAt, new Date())))
    .orderBy(bookingEmail.nextAttemptAt).limit(5);
  await Promise.all(rows.map(({ id }) => deliverBookingEmail(id)));
  return rows.length;
}
