import { eq } from "drizzle-orm";
import { CalendarPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Facts, Place } from "../../../components/booking-detail";
import { LeaveMeeting } from "../../../components/forms/brought";
import { GuestSpan } from "../../../components/guest-clock";
import { PublicPage } from "../../../components/public-page";
import { PublicReceipt } from "../../../components/public-receipt";
import { Status } from "../../../components/ui";
import { getDb } from "../../../../server/db";
import { meetingFields, meetingLocation, meetingTitle } from "../../../../server/meeting-details";
import { publicPictures } from "../../../../server/public-pictures";
import { booking, bookingAttendee, bookingLink, eventType, poll, user, workspace } from "../../../../server/schema";
import { zoneName } from "../../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Your meeting", referrer: "no-referrer", robots: { index: false, follow: false } };

/** For somebody the guest brought. It shows the meeting and nothing that changes it for others. */
export default async function BroughtPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [meeting] = await getDb().select({
    email: bookingAttendee.email, timezone: bookingAttendee.timezone, start: booking.startUtc, end: booking.endUtc, status: booking.status, guest: booking.inviteeName, guestTimezone: booking.inviteeTimezone,
    hostName: user.name, username: user.username, image: user.image, workspaceLogo: workspace.logo, ...meetingFields,
  }).from(bookingAttendee).innerJoin(booking, eq(booking.id, bookingAttendee.bookingId)).innerJoin(user, eq(user.id, booking.hostId))
    .leftJoin(workspace, eq(workspace.id, user.workspaceId)).leftJoin(eventType, eq(booking.eventTypeId, eventType.id))
    .leftJoin(bookingLink, eq(booking.bookingLinkId, bookingLink.id)).leftJoin(poll, eq(booking.pollId, poll.id))
    .where(eq(bookingAttendee.token, token)).limit(1);
  if (!meeting) return <PublicPage title="You are not in this meeting" note="You were taken off, or the link is not complete. You get no more emails about it." />;

  const { start, end, hostName } = meeting, zone = meeting.timezone ?? meeting.guestTimezone, now = Date.now();
  const cancelled = meeting.status === "cancelled", started = start.getTime() <= now, over = end.getTime() <= now, place = meetingLocation(meeting), pictures = publicPictures(meeting);
  return <main data-booking-page="">
    <PublicReceipt logo={pictures.logo} label="Your meeting" title={cancelled ? "This meeting is cancelled" : over ? "This meeting is over" : started ? "This meeting has started" : "You are in this meeting"}
      status={cancelled ? <Status tone="critical">Cancelled</Status> : over ? <Status tone="neutral">Finished</Status> : started ? <Status tone="info">Happening now</Status> : <Status tone="success">Confirmed</Status>}
      about={{ host: { name: hostName, username: meeting.username, photo: pictures.photo }, minutes: Math.round((end.getTime() - start.getTime()) / 60_000), title: meetingTitle(meeting), description: null }}>
      <Facts items={[
        ["When", <><GuestSpan start={start.toISOString()} end={end.toISOString()} timezone={zone} /><small>{zoneName(zone, start)}</small></>],
        ["Where", !cancelled && (place ? <Place place={place} /> : over ? null : `Not set yet. ${hostName} will let you know.`)],
        ["Added by", meeting.guest],
        ["You", meeting.email],
      ]} />
      {!cancelled && !started && <>
        <div data-note="">You get an email when something changes. Only {meeting.guest} and {hostName} can move or cancel the meeting.</div>
        <div data-receipt-actions=""><Button asChild data-action="secondary"><a href={`/api/public/bookings/${token}/calendar`} download><CalendarPlus aria-hidden />Add to your calendar</a></Button><LeaveMeeting token={token} guest={meeting.guest} /></div>
      </>}
    </PublicReceipt>
  </main>;
}
