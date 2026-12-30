import { asc, eq } from "drizzle-orm";

import { BookingConfirmationActions } from "../../components/booking-confirmation-actions";
import { CalendarPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Facts, Place } from "../../components/booking-detail";
import { PublicPage } from "../../components/public-page";
import { Status } from "../../components/ui";
import { bookingEmailStatus } from "../../../server/booking-email";
import { getDb } from "../../../server/db";
import { booking, bookingAnswer, bookingLink, bookingReminder, eventType, poll, user } from "../../../server/schema";
import { meetingFields, meetingLocation } from "../../../server/meeting-details";
import { getAvailabilityRules } from "../../../server/slots";
import { formatInstant, formatSpan, zoneName } from "../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Booking details", referrer: "no-referrer", robots: { index: false, follow: false } };

const deliveryLabels = {
  pending: "We’ll email these details shortly. You can also save this page.",
  accepted: "We’ve emailed these details to you.",
  failed: "We couldn’t email you. Your booking is saved, so keep this page.",
  unknown: "We’re not sure the email arrived. Your booking is saved, so keep this page.",
  unconfigured: "We couldn’t email you. Your booking is saved, so keep this page.",
  superseded: "Keep this page for your booking details.",
  limited: "No email was sent. Your booking is saved, so keep this page.",
};

const reminderLabels = {
  scheduled: "You’ll get a reminder five minutes before the meeting.",
  cancelled: null,
  "too-soon": "The meeting starts too soon for a reminder.",
  unconfigured: null,
  failed: "You may not get a reminder, so add the meeting to your calendar.",
  limited: "You won’t get a reminder, so add the meeting to your calendar.",
};

export default async function BookingConfirmationPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [confirmedBooking] = await getDb()
    .select({
      id: booking.id,
      hostId: booking.hostId,
      pollId: booking.pollId,
      startUtc: booking.startUtc,
      endUtc: booking.endUtc,
      status: booking.status,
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
      durationMinutes: eventType.durationMinutes,
      hostName: user.name,
      username: user.username,
    })
    .from(booking)
    .leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .innerJoin(user, eq(booking.hostId, user.id))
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
  const [rules, delivery] = await Promise.all([getAvailabilityRules(confirmedBooking.hostId), bookingEmailStatus(confirmedBooking.id)]);
  const [reminder] = await getDb().select().from(bookingReminder).where(eq(bookingReminder.bookingId, confirmedBooking.id)).limit(1);
  const hasStarted = confirmedBooking.startUtc.getTime() <= Date.now();
  const location = meetingLocation(confirmedBooking);
  const reminderLabel = reminder && confirmedBooking.status === "active" && !hasStarted ? reminderLabels[reminder.status] : null;
  const isOneOffBooking = confirmedBooking.bookingLinkKind === "one_off";
  const cancelled = confirmedBooking.status === "cancelled", { hostName, inviteeTimezone: zone, startUtc, endUtc } = confirmedBooking;
  const status = cancelled ? <Status tone="critical">Cancelled</Status> : hasStarted ? <Status tone="neutral">Started</Status> : <Status tone="success">Confirmed</Status>;

  return (
    <PublicPage host={hostName} seed={confirmedBooking.username} status={status}
      title={isOneOffBooking ? confirmedBooking.meetingName ?? "Meeting" : confirmedBooking.pollTitle ?? confirmedBooking.eventName ?? "Meeting"}
      note={isOneOffBooking ? confirmedBooking.meetingDescription : undefined}>
      <section data-panel="" data-receipt="" aria-label="Your booking">
        <Facts items={[
          ["When", <>{formatSpan(startUtc, endUtc, zone)}<small>{zoneName(zone, startUtc)}</small></>],
          ["Where", !cancelled && (location ? <Place place={location} /> : `Not set yet. ${hostName} will let you know.`)],
          ["Booked for", <>{confirmedBooking.inviteeName}<small>{confirmedBooking.inviteeEmail}</small></>],
          ["Cancelled by", cancelled && confirmedBooking.cancellationActor && (confirmedBooking.cancellationActor === "invitee" ? "You" : hostName)],
          ["Reason", cancelled && confirmedBooking.cancellationReason],
          ["Earlier times", confirmedBooking.rescheduleHistory.length > 0 && <ul>{confirmedBooking.rescheduleHistory.map((previous, index) => <li key={index}>{formatInstant(new Date(previous.startUtc), zone)}</li>)}</ul>],
          ...answers.map(({ questionLabel, answer }): [string, string] => [questionLabel, answer]),
        ]} />
        <p data-note="">{delivery ? deliveryLabels[delivery] : "Save this page to keep your booking details."}{reminderLabel && ` ${reminderLabel}`}</p>
        {!cancelled && <div><Button asChild data-action="secondary"><a href={`/api/public/bookings/${token}/calendar`} download><CalendarPlus aria-hidden />Add to your calendar</a></Button></div>}
        {!cancelled && !hasStarted && (isOneOffBooking || confirmedBooking.username) && (
          <BookingConfirmationActions
            token={token}
            username={isOneOffBooking ? null : confirmedBooking.username}
            eventSlug={confirmedBooking.eventSlug ?? ""}
            durationMinutes={Math.round((endUtc.getTime() - startUtc.getTime()) / 60000)}
            timezone={zone}
            horizonDays={confirmedBooking.pollId ? null : rules.bookingHorizonDays}
          />
        )}
      </section>
    </PublicPage>
  );
}
