import type { ComponentProps } from "react";
import { BookingWidget } from "./booking-widget";

type Host = { name: string; username: string | null; photo?: string | null; logo?: string | null };
type Meeting = { name: string; durationMinutes: number; description: string | null; location: string | null };

/** The booking page of an event type and of a personal link. */
export function PublicBooking({ host, meeting, note, ...widget }: { host: Host; meeting: Meeting; note?: string } & Omit<ComponentProps<typeof BookingWidget>, "durationMinutes" | "hostName" | "about" | "logo">) {
  return <main data-booking-page="">
    <BookingWidget {...widget} durationMinutes={meeting.durationMinutes} hostName={host.name} logo={host.logo}
      about={{ host, title: meeting.name, minutes: meeting.durationMinutes, description: meeting.description, place: meeting.location, note }} />
  </main>;
}
