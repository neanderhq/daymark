// AWS Lambda's Node 22 runtime supplies the native AWS SDK. No cloud keys are bundled.
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { emailHtml, emailText, meetingTime } from "./email-layout.mjs";

const optionalText = (value, limit) => value === undefined || value === null || (typeof value === "string" && value.length <= limit);

function knownTimezone(value) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
  catch { return false; }
}

/** @param event One message. Reminders of an earlier version carry a token instead of a path, and some no time zone. */
export function reminderEmail(event, env = process.env) {
  const origin = new URL(env.DAYMARK_APP_URL);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname))) throw new Error("Invalid application origin");
  const path = event?.path ?? "/booking/" + event?.token, person = event?.with ?? event?.hostName;
  if (!event || typeof event.title !== "string" || event.title.length > 200 || /[\r\n]/.test(event.title)
    || !/^\/(?:booking\/(?:with\/)?[A-Za-z0-9_-]{32,64}|dashboard\/bookings\/[a-f0-9-]{36})$/.test(path) || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(event.recipient)
    || !Number.isFinite(Date.parse(event.startsAt)) || !optionalText(event.timezone, 100) || !optionalText(event.action, 100) || !optionalText(event.note, 200)
    || !optionalText(person, 200) || !optionalText(event.location, 2000)) throw new Error("Invalid booking reminder");
  if (!env.NEANDER_EMAIL_FROM || !env.AWS_SES_CONFIGURATION_SET) throw new Error("Managed email not ready");
  const heading = "Meeting reminder";
  const timezone = event.timezone && knownTimezone(event.timezone) ? event.timezone : "UTC";
  const message = { heading, title: event.title, rows: [
    { label: "Starts", value: meetingTime(new Date(event.startsAt), null, timezone) },
    ...(person ? [{ label: "With", value: person }] : []),
    ...(event.location ? [{ label: "Where", value: event.location }] : []),
  ], ...(event.note ? { note: event.note } : {}), action: { label: event.action ?? "Open your booking details", url: new URL(path, origin.origin).href } };
  return { FromEmailAddress: env.NEANDER_EMAIL_FROM, ConfigurationSetName: env.AWS_SES_CONFIGURATION_SET,
    Destination: { ToAddresses: [event.recipient] },
    Content: { Simple: { Subject: { Data: heading + ": " + event.title, Charset: "UTF-8" },
      Body: {
        Text: { Data: emailText(message), Charset: "UTF-8" },
        Html: { Data: emailHtml(message), Charset: "UTF-8" },
      } } },
  };
}

export async function handler(event) {
  const { bookingId, minutes, token, recipient, startsAt, claimKey } = event;
  const earlier = minutes === undefined ? reminderEmail(event) : null;
  const claim = await fetch(new URL("/api/public/booking-reminder/claim", process.env.DAYMARK_APP_URL), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(earlier ? { bookingId, token, recipient, startsAt, claimKey } : { bookingId, minutes, claimKey }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (claim.status === 404) return { skipped: true };
  if (claim.status !== (earlier ? 204 : 200)) throw new Error("Booking reminder could not be claimed");
  const emails = earlier ? [earlier] : (await claim.json()).messages;

  // The reminder is claimed now. A duplicate invocation must never retry an ambiguous SES outcome.
  const client = new SESv2Client({ maxAttempts: 1 });
  try {
    // One that can't be written holds back nobody else's.
    const sent = await Promise.allSettled(emails.map(async (email) => client.send(new SendEmailCommand(earlier ? email : reminderEmail(email)))));
    const messageIds = sent.flatMap(({ value }) => value?.MessageId ?? []);
    console.info(JSON.stringify({ bookingId, minutes, status: "ses-accepted", messageIds }));
    if (messageIds.length < emails.length) throw new Error(`${emails.length - messageIds.length} of ${emails.length} reminders were not accepted`);
    return { messageId: messageIds[0], messageIds };
  } finally { client.destroy(); }
}
