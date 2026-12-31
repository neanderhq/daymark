"use client";

import type { ReactNode } from "react";
import { CalendarCheck, Clock, MapPin } from "lucide-react";
import { Place } from "./booking-detail";
import { InitialsAvatar, PeoplePictures } from "./initials-avatar";
import { Tip } from "./tip";

export type About = {
  host: { name: string; username: string | null; photo?: string | null };
  title: string; minutes: number; description?: string | null; place?: string | null; note?: string;
};

/** One card for everything a guest does with a meeting: what it is about on the left, the step beside it. */
export function BookingCard({ about, step, view = "month", when, zone, aside, children, label = "Book a meeting" }: {
  about?: About; step: "pick" | "form" | "receipt"; view?: "month" | "week";
  /** The chosen time, in words. */ when?: ReactNode; zone?: ReactNode; /** Below the facts. */ aside?: ReactNode; children: ReactNode; label?: string;
}) {
  const { host } = about ?? {};
  return <div data-booking-frame="">
    <section data-booking={step} data-view={view} data-bare={about ? undefined : ""} aria-label={label}>
      {about && host && <header data-booking-about="">
        <PeoplePictures value={host.photo && host.username ? { [host.username]: host.photo } : {}}>
          <p data-host=""><InitialsAvatar id={host.username} name={host.name} /><span>{host.name}</span></p>
        </PeoplePictures>
        <h1>{about.title}</h1>
        {about.description && <p data-prewrap="">{about.description}</p>}
        <ul>
          {when && <li data-when=""><CalendarCheck aria-hidden /><span>{when}</span></li>}
          <li><Clock aria-hidden /><span>{about.minutes} minutes</span></li>
          {about.place && <li><MapPin aria-hidden /><span><Place place={about.place} /></span></li>}
          {zone}
        </ul>
        {about.note && <p>{about.note}</p>}
        {aside}
      </header>}
      {children}
    </section>
  </div>;
}

/** Two choices side by side. */
export function Pair<Value extends string>({ label, value, onChange, options }: {
  label: string; value: Value; onChange: (value: Value) => void; options: readonly { value: Value; label: ReactNode; name?: string }[];
}) {
  return <div role="group" aria-label={label} data-pair-switch="">
    {options.map(option => {
      const button = <button key={option.value} type="button" aria-label={option.name} aria-pressed={option.value === value} onClick={() => onChange(option.value)}>{option.label}</button>;
      return option.name ? <Tip key={option.value} label={option.name}>{button}</Tip> : button;
    })}
  </div>;
}
