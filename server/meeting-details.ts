import { booking, bookingLink, eventType, poll } from "./schema";

export const meetingFields = {
  eventTitle: eventType.name, eventLocation: eventType.location,
  oneOffTitle: bookingLink.meetingName, oneOffLocation: bookingLink.location,
  pollTitle: poll.title, pollLocation: poll.location,
  ownLocation: booking.location,
};

type Meeting = {
  eventTitle: string | null; eventLocation: string | null;
  oneOffTitle: string | null; oneOffLocation: string | null;
  pollTitle: string | null; pollLocation: string | null;
  ownLocation: string | null;
};

export function meetingTitle(meeting: Meeting) {
  return meeting.pollTitle ?? meeting.oneOffTitle ?? meeting.eventTitle ?? "Meeting";
}

// The page a poll is booked through describes a different meeting, so its place never counts for the poll.
export function meetingLocation(meeting: Meeting) {
  if (typeof meeting.ownLocation === "string") return meeting.ownLocation || null;
  return meeting.pollTitle === null ? meeting.oneOffLocation ?? meeting.eventLocation : meeting.pollLocation;
}

/** Grows with every move, change of the place and cancellation. */
export function bookingRevision({ history, placeChanges, cancelled = false }: { history: unknown[]; placeChanges: number; cancelled?: boolean }) {
  return history.length + placeChanges + (cancelled ? 1 : 0);
}

/** Guest's words for somebody else's mailbox: short and without links. */
export const plainWords = (value: string) => value.replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/gi, "[link removed]")
  // Mail apps turn "shop.com" into a link as well. With a space after the dot they don't, and "Dr.Meier" stays a name.
  .replace(/(?<=\S)[.。．｡](?=[\p{L}\p{N}])/gu, ". ").slice(0, 200);
