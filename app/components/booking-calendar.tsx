"use client";

import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { shiftMonth } from "./booking-days";
import { Tip } from "./tip";
import { Button } from "./ui";

const words = (day: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));

/** A month to choose a day from. `days` are whole weeks from Monday. */
export function BookingCalendar({ month, days, date, availableDates, loading, min, max, onMonth, onDate, small, children }: {
  month: string;
  days: (string | null)[];
  date: string;
  availableDates: string[];
  loading: boolean;
  min: string;
  max?: string;
  onMonth: (month: string) => void;
  /** `pressed` is false while the arrow keys only pass over the day. */
  onDate: (date: string, pressed: boolean) => void;
  small?: boolean;
  /** Between the month and its arrows. */ children?: ReactNode;
}) {
  const first = availableDates.find(day => days.includes(day)), entry = date && availableDates.includes(date) && days.includes(date) ? date : first;
  const named = days.find(day => day && !day.startsWith(month));
  return <div data-calendar="" data-small={small || undefined} role="group" aria-label="Free days" aria-busy={loading}>
    <div data-calendar-nav="">
      <h3 aria-live="polite">{words(`${month}-01`, { month: "long" })} <span>{month.slice(0, 4)}</span></h3>
      {children}
      <Tip label="Previous month"><Button variant="secondary" type="button" aria-label="Previous month" disabled={month <= min.slice(0, 7)} onClick={() => onMonth(shiftMonth(month, -1))}><ChevronLeft aria-hidden /></Button></Tip>
      <Tip label="Next month"><Button variant="secondary" type="button" aria-label="Next month" disabled={Boolean(max && month >= max.slice(0, 7))} onClick={() => onMonth(shiftMonth(month, 1))}><ChevronRight aria-hidden /></Button></Tip>
    </div>
    <div data-calendar-days="">
      {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(day => <b key={day}>{day}</b>)}
      {days.map((value, index) => {
        if (!value) return <span key={index} />;
        const available = availableDates.includes(value);
        return <button type="button" key={value} disabled={loading || !available}
          aria-label={`${words(value, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}${available ? ", free times" : ", nothing free"}`}
          tabIndex={value === entry ? 0 : -1}
          data-calendar-date={value}
          onKeyDown={event => {
            const direction = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 7, ArrowUp: -7 }[event.key];
            if (direction === undefined) return;
            event.preventDefault();
            for (let next = index + direction; next >= 0 && next < days.length; next += direction) {
              const candidate = days[next];
              if (!candidate || !availableDates.includes(candidate)) continue;
              onDate(candidate, false);
              event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-calendar-date="${candidate}"]`)?.focus();
              break;
            }
          }}
          aria-pressed={date === value} aria-current={value === min ? "date" : undefined}
          onClick={() => onDate(value, true)}>
          {value === named && <small aria-hidden>{words(value, { month: "short" })}</small>}{Number(value.slice(8))}
        </button>;
      })}
      {/* Every month takes six rows, so nothing below or beside it moves. */}
      {!small && Array.from({ length: 42 - days.length }, (_, index) => <span key={`rest-${index}`} data-rest="" />)}
    </div>
    <p role="status" className="sr-only">{loading ? "Looking for free days…" : first ? "" : "No free days this month."}</p>
  </div>;
}
