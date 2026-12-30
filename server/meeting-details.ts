import { bookingLink, eventType, poll } from "./schema";

export const meetingFields = {
  eventTitle: eventType.name, eventLocation: eventType.location,
  oneOffTitle: bookingLink.meetingName, oneOffLocation: bookingLink.location,
  pollTitle: poll.title,
};

type Meeting = {
  eventTitle: string | null; eventLocation: string | null;
  oneOffTitle: string | null; oneOffLocation: string | null; pollTitle: string | null;
};

export function meetingTitle(meeting: Meeting) {
  return meeting.pollTitle ?? meeting.oneOffTitle ?? meeting.eventTitle ?? "Meeting";
}

// A poll has no place of its own. The page it is booked through describes a different meeting.
export function meetingLocation(meeting: Meeting) {
  return meeting.pollTitle === null ? meeting.oneOffLocation ?? meeting.eventLocation : null;
}
