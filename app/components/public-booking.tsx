"use client";

import type { ComponentProps } from "react";
import { Clock, MapPin } from "lucide-react";
import { BookingWidget } from "./booking-widget";
import { Place } from "./booking-detail";
import { PublicPage } from "./public-page";

type Meeting = { name: string; durationMinutes: number; description: string | null; location: string | null };

/** The booking page of an event type and of a personal link. */
export function PublicBooking({ host, meeting, note, ...widget }: { host: { name: string; username: string | null }; meeting: Meeting; note?: string } & Omit<ComponentProps<typeof BookingWidget>, "durationMinutes" | "hostName">) {
  return <PublicPage host={host.name} seed={host.username} title={meeting.name} note={note} facts={<>
    <ul data-public-facts="">
      <li><Clock aria-hidden />{meeting.durationMinutes} minutes</li>
      {meeting.location && <li><MapPin aria-hidden /><span><Place place={meeting.location} /></span></li>}
    </ul>
    {meeting.description && <p data-prewrap="">{meeting.description}</p>}
  </>}>
    <section data-panel="" aria-label="Book a meeting"><BookingWidget {...widget} durationMinutes={meeting.durationMinutes} hostName={host.name} /></section>
  </PublicPage>;
}
