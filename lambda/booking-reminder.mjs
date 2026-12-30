// AWS Lambda's Node 22 runtime supplies the native AWS SDK. No cloud keys are bundled.
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { emailHtml, emailText, meetingTime } from "./email-layout.mjs";

const optionalText = (value, limit) => value === undefined || value === null || (typeof value === "string" && value.length <= limit);

function knownTimezone(value) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
  catch { return false; }
}

export function reminderEmail(event, env = process.env) {
  const origin = new URL(env.DAYMARK_APP_URL);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname))) throw new Error("Invalid application origin");
  if (!event || typeof event.title !== "string" || event.title.length > 200 || /[\r\n]/.test(event.title)
    || !/^[A-Za-z0-9_-]{32,64}$/.test(event.token) || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(event.recipient)
    || !Number.isFinite(Date.parse(event.startsAt)) || !optionalText(event.timezone, 100)
    || !optionalText(event.hostName, 200) || !optionalText(event.location, 2000)) throw new Error("Invalid booking reminder");
  const link = new URL("/booking/" + event.token, origin.origin).href;
  if (!env.NEANDER_EMAIL_FROM || !env.AWS_SES_CONFIGURATION_SET) throw new Error("Managed email not ready");
  const heading = "Meeting reminder";
  // Reminders scheduled by an earlier version carry no time zone.
  const timezone = event.timezone && knownTimezone(event.timezone) ? event.timezone : "UTC";
  const message = { heading, title: event.title, rows: [
    { label: "Starts", value: meetingTime(new Date(event.startsAt), null, timezone) },
    ...(event.hostName ? [{ label: "With", value: event.hostName }] : []),
    ...(event.location ? [{ label: "Where", value: event.location }] : []),
  ], action: { label: "Open your booking details", url: link } };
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
  const email = reminderEmail(event);
  const { bookingId, token, recipient, startsAt, claimKey } = event;
  const claim = await fetch(new URL("/api/public/booking-reminder/claim", process.env.DAYMARK_APP_URL), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bookingId, token, recipient, startsAt, claimKey }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (claim.status === 404) return { skipped: true };
  if (claim.status !== 204) throw new Error("Booking reminder could not be claimed");

  // A duplicate invocation must never retry an ambiguous SES outcome.
  const client = new SESv2Client({ maxAttempts: 1 });
  try {
    const result = await client.send(new SendEmailCommand(email));
    console.info(JSON.stringify({ bookingId, status: "ses-accepted", messageId: result.MessageId }));
    return { messageId: result.MessageId };
  } finally { client.destroy(); }
}
