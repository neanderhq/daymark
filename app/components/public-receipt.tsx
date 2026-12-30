"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { BookingCard, type About } from "./booking-card";
import { BookingActions } from "./booking-confirmation-actions";
import { BookingWidget } from "./booking-widget";
import { Button } from "./ui";

/** A booked meeting. Moving it happens in the same card. */
export function PublicReceipt({ about, title, status, children, change, logo, label = "Your booking" }: {
  label?: string; about: About; title: string; status: ReactNode; children: ReactNode; logo?: string | null;
  /** Absent when nothing can be changed any more. */
  change?: { token: string; username: string | null; eventSlug: string; durationMinutes: number; timezone: string; horizonDays: number | null };
}) {
  const router = useRouter(), heading = useRef<HTMLHeadingElement>(null);
  const [moving, setMoving] = useState(false), [back, setBack] = useState(false);
  useEffect(() => { if (back) heading.current?.focus(); }, [back]);
  const stop = () => { setMoving(false); setBack(true); };
  if (moving && change?.username) return <BookingWidget about={about} logo={logo} username={change.username} eventSlug={change.eventSlug} durationMinutes={change.durationMinutes} questions={[]} horizonDays={change.horizonDays} idPrefix="invitee-booking"
    reschedule={{ token: change.token, timezone: change.timezone, onRescheduled: () => { stop(); router.refresh(); } }}
    aside={<div><Button type="button" variant="secondary" onClick={stop}>Keep the current time</Button></div>} />;
  return <BookingCard about={about} step="receipt" label={label}>
    <div data-booking-step="">
      <div data-title-row=""><h2 ref={heading} tabIndex={-1}>{title}</h2>{status}</div>
      {children}
      {change && <BookingActions {...change} authorization={{ kind: "invitee", token: change.token }} onMove={() => { setBack(false); setMoving(true); }} />}
    </div>
  </BookingCard>;
}
