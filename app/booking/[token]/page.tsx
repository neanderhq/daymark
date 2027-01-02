import { and, asc, desc, eq, isNotNull } from "drizzle-orm";

import { CalendarPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { CopyButton } from "../../components/copy-button";
import { Facts, Place } from "../../components/booking-detail";
import { BroughtPeople } from "../../components/forms/brought";
import { GuestReminders } from "../../components/forms/guest-reminders";
import { GuestSpan } from "../../components/guest-clock";
import { PublicPage } from "../../components/public-page";
import { PublicReceipt } from "../../components/public-receipt";
import { listed, span } from "../../components/reminder-words";
import { Status } from "../../components/ui";
import { maxBrought, missedOut } from "../../../server/brought";
import { bookingEmailConfigured, bookingEmailStatus, endedByLeaving } from "../../../server/booking-email";
import { getDb } from "../../../server/db";
import { booking, bookingAnswer, bookingAttendee, bookingLink, meetingReminder, eventType, poll, user, workspace } from "../../../server/schema";
import { meetingFields, meetingLocation } from "../../../server/meeting-details";
import { publicPictures } from "../../../server/public-pictures";
import { getSchedule } from "../../../server/slots";
import { formatInstant, zoneName } from "../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Booking details", referrer: "no-referrer", robots: { index: false, follow: false } };

const deliveryLabels = {
  pending: "We’ll email these details shortly. You can also save this page.",
  failed: "We couldn’t email you. Your meeting is booked. Keep the link to this page: you need it to change or cancel.",
  unknown: "We’re not sure the email arrived. Your meeting is booked. Keep the link to this page: you need it to change or cancel.",
  unconfigured: "You won’t get an email. Your meeting is booked. Keep the link to this page: you need it to change or cancel.",
  superseded: "Keep this page for your booking details.",
  limited: "No email was sent. Your meeting is booked. Keep the link to this page: you need it to change or cancel.",
};

const reminderLabels = {
  failed: "You may not get a reminder, so add the meeting to your calendar.",
  limited: "You won’t get a reminder, so add the meeting to your calendar.",
};

export default async function BookingConfirmationPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [confirmedBooking] = await getDb()
    .select({
      id: booking.id,
      hostId: booking.hostId,
      eventTypeId: booking.eventTypeId,
      pollId: booking.pollId,
      startUtc: booking.startUtc,
      endUtc: booking.endUtc,
      status: booking.status,
      remindersOff: booking.remindersOff,
      rescheduleHistory: booking.rescheduleHistory,
      cancellationActor: booking.cancellationActor,
      cancellationReason: booking.cancellationReason,
      inviteeName: booking.inviteeName,
      inviteeEmail: booking.inviteeEmail,
      inviteeTimezone: booking.inviteeTimezone,
      bookingLinkKind: bookingLink.kind,
      meetingName: bookingLink.meetingName,
      meetingDescription: bookingLink.description,
      ...meetingFields,
      meetingDurationMinutes: bookingLink.durationMinutes,
      eventName: eventType.name,
      eventSlug: eventType.slug,
      bringsOthers: eventType.bringsOthers,
      durationMinutes: eventType.durationMinutes,
      hostName: user.name,
      username: user.username,
      image: user.image,
      workspaceLogo: workspace.logo,
    })
    .from(booking)
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .innerJoin(user, eq(booking.hostId, user.id))
    .leftJoin(workspace, eq(workspace.id, user.workspaceId))
    .leftJoin(poll, eq(booking.pollId, poll.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id))
    .where(eq(booking.confirmationToken, token))
    .limit(1);

  if (!confirmedBooking) {
    return <PublicPage title="This booking link isn’t valid" note="Check that you copied the whole link." />;
  }

  const answers = await getDb()
    .select({
      questionLabel: bookingAnswer.questionLabel,
      answer: bookingAnswer.answer,
    })
    .from(bookingAnswer)
    .where(eq(bookingAnswer.bookingId, confirmedBooking.id))
    .orderBy(asc(bookingAnswer.position));
  const [{ rules }, delivery, left] = await Promise.all([getSchedule(confirmedBooking.hostId, confirmedBooking.pollId ? null : confirmedBooking.eventTypeId), bookingEmailStatus(confirmedBooking.id), endedByLeaving(confirmedBooking.id)]);
  const reminders = await getDb().select().from(meetingReminder).where(eq(meetingReminder.bookingId, confirmedBooking.id)).orderBy(desc(meetingReminder.minutes));
  const brought = await getDb().select({ email: bookingAttendee.email }).from(bookingAttendee)
    .where(and(eq(bookingAttendee.bookingId, confirmedBooking.id), isNotNull(bookingAttendee.token))).orderBy(asc(bookingAttendee.position));
  const missing = brought.length ? await missedOut(confirmedBooking.id) : new Set<string>();
  const hasStarted = confirmedBooking.startUtc.getTime() <= Date.now();
  const location = meetingLocation(confirmedBooking);
  const waiting = confirmedBooking.status === "active" && !hasStarted ? reminders.filter(({ claimedAt }) => !claimedAt) : [];
  const planned = waiting.filter(({ status, scheduledFor }) => status === "scheduled" && scheduledFor.getTime() > Date.now());
  const trouble = waiting.find(({ status }) => status === "failed") ?? waiting.find(({ status }) => status === "limited");
  const missed = confirmedBooking.status === "active" && !hasStarted && !planned.length && reminders.some(({ deliveries, retryAt }) => deliveries.guest === "refused" && !retryAt);
  const reminderLabel = missed ? "We couldn’t email you a reminder, so add the meeting to your calendar." : trouble ? reminderLabels[trouble.status as keyof typeof reminderLabels] : waiting.length && waiting.length === reminders.length && waiting.every(({ status }) => status === "too-soon") ? "The meeting starts too soon for a reminder." : null;
  const isOneOffBooking = confirmedBooking.bookingLinkKind === "one_off";
  const cancelled = confirmedBooking.status === "cancelled", { hostName, inviteeTimezone: zone, startUtc, endUtc } = confirmedBooking;
  const over = endUtc.getTime() <= Date.now();
  const deliveryNote = !cancelled && hasStarted ? over ? "Keep this page if you need the details later." : "It can no longer be changed here."
    : cancelled ? delivery === "accepted" ? `We emailed this to ${confirmedBooking.inviteeEmail}.` : "No email about this was sent."
    : delivery === "accepted" ? `We emailed these details to ${confirmedBooking.inviteeEmail}. If that address is wrong, keep the link to this page.`
      : delivery ? deliveryLabels[delivery] : "Keep the link to this page: you need it to change or cancel.";
  const status = cancelled ? <Status tone="critical">Cancelled</Status> : over ? <Status tone="neutral">Finished</Status> : hasStarted ? <Status tone="info">Happening now</Status> : <Status tone="success">Confirmed</Status>;

  const minutes = Math.round((endUtc.getTime() - startUtc.getTime()) / 60_000), pictures = publicPictures(confirmedBooking);
  return <main data-booking-page="">
    <PublicReceipt status={status} logo={pictures.logo}
      title={cancelled ? "This meeting is cancelled" : over ? "This meeting is over" : hasStarted ? "This meeting has started" : "This meeting is booked"}
      about={{
        host: { name: hostName, username: confirmedBooking.username, photo: pictures.photo }, minutes,
        title: isOneOffBooking ? confirmedBooking.meetingName ?? "Meeting" : confirmedBooking.pollTitle ?? confirmedBooking.eventName ?? "Meeting",
        description: isOneOffBooking ? confirmedBooking.meetingDescription : null,
      }}
      change={!cancelled && !hasStarted && (isOneOffBooking || confirmedBooking.username) ? {
        token, username: isOneOffBooking ? null : confirmedBooking.username, eventSlug: confirmedBooking.eventSlug ?? "",
        durationMinutes: minutes, timezone: zone, horizonDays: confirmedBooking.pollId ? null : rules.bookingHorizonDays,
      } : undefined}>
        <Facts items={[
          ["When", <><GuestSpan start={startUtc.toISOString()} end={endUtc.toISOString()} timezone={zone} /><small>{zoneName(zone, startUtc)}</small></>],
          ["Where", !cancelled && (location ? <Place place={location} /> : over ? null : `Not set yet. ${hostName} will let you know.`)],
          ["Booked for", <>{confirmedBooking.inviteeName}<small>{confirmedBooking.inviteeEmail}</small></>],
          ["Cancelled by", cancelled && !left && confirmedBooking.cancellationActor && (confirmedBooking.cancellationActor === "invitee" ? "You" : hostName)],
          ["Reason", cancelled && confirmedBooking.cancellationReason],
          ["Earlier times", confirmedBooking.rescheduleHistory.length > 0 && <ul>{confirmedBooking.rescheduleHistory.map((previous, index) => <li key={index}>{formatInstant(new Date(previous.startUtc), zone)}</li>)}</ul>],
          ...answers.map(({ questionLabel, answer }): [string, string] => [questionLabel, answer]),
        ]} />
        <BroughtPeople token={token} people={brought.map(({ email }) => ({ email, missed: missing.has(email) }))} max={maxBrought} guestEmail={confirmedBooking.inviteeEmail} canRemove={!cancelled && !hasStarted}
          canAdd={!cancelled && !hasStarted && !confirmedBooking.pollId && !!confirmedBooking.bringsOthers && bookingEmailConfigured()} />
        <div data-note=""><span>{deliveryNote}{reminderLabel && ` ${reminderLabel}`} </span>{!trouble && planned.length > 0 && <GuestReminders token={token} off={confirmedBooking.remindersOff} text={`You’ll get a reminder ${listed(planned.map(({ minutes }) => span(minutes)))} before the meeting.`} />}</div>
        {!cancelled && <div data-receipt-actions="">{!over && <Button asChild data-action="secondary"><a href={`/api/public/bookings/${token}/calendar`} download><CalendarPlus aria-hidden />Add to your calendar</a></Button>}<CopyButton value={new URL(`/booking/${token}`, process.env.DAYMARK_APP_URL).href} label="Copy link to this page" /></div>}
    </PublicReceipt>
  </main>;
}
