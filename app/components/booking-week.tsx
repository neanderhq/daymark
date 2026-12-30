"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { formatDay, formatMinute, formatTimeInTimezone, formatTimeSpan, getDateInTimezone, getMinuteInTimezone } from "../../server/timezone";
import { weekPlan } from "./booking-days";

const short = (day: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const hours = Array.from({ length: 24 }, (_, hour) => hour * 60);

/** Seven days with hours. It draws the free times it is given and nothing else. */
export function BookingWeek({ dates, free, timezone, durationMinutes, h24, loading, entry, onChoose }: {
  dates: string[]; free: Record<string, string[]>; timezone: string; durationMinutes: number; h24: boolean; loading: boolean;
  /** The day the keyboard starts on. */ entry: string; onChoose: (start: string, date: string) => void;
}) {
  const plan = useMemo(() => weekPlan(dates, free, timezone, durationMinutes), [dates, free, timezone, durationMinutes]);
  const [now, setNow] = useState(() => new Date()), [at, setAt] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 30_000); return () => clearInterval(timer); }, []);

  const all = plan.flatMap(day => day.starts), smallest = Math.min(60, durationMinutes, ...all.map(start => start.height));
  // Short steps need taller hours, so that each start can still be pressed.
  const hour = Math.max(56, Math.min(144, Math.round(60 / smallest * 24)));
  const focusable = all.some(({ start }) => start === at) ? at : (plan.find(day => day.date === entry && day.starts.length) ?? plan.find(day => day.starts.length))?.starts[0].start;
  const earliest = all.length ? Math.min(...all.map(({ minute }) => minute)) : 8 * 60;
  const today = getDateInTimezone(now, timezone), minute = getMinuteInTimezone(now, timezone);

  // A new week opens at its first free time.
  useLayoutEffect(() => { if (!loading) box.current?.scrollTo({ top: Math.max(0, earliest / 60 * hour - hour / 2) }); }, [loading, dates, earliest, hour, timezone]);

  function move(event: KeyboardEvent, day: number, index: number) {
    let next: string | undefined;
    const starts = plan[day].starts;
    if (event.key === "ArrowDown") next = starts[index + 1]?.start;
    else if (event.key === "ArrowUp") next = starts[index - 1]?.start;
    else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const step = event.key === "ArrowRight" ? 1 : -1;
      let other = day + step;
      while (plan[other] && !plan[other].starts.length) other += step;
      const near = (start: { minute: number }) => Math.abs(start.minute - starts[index].minute);
      next = plan[other]?.starts.reduce((best, start) => near(start) < near(best) ? start : best).start;
    } else return;
    event.preventDefault();
    if (next) { setAt(next); box.current?.querySelector<HTMLButtonElement>(`[data-start="${next}"]`)?.focus(); }
  }

  const place = (from: number, height: number): CSSProperties => ({ top: from / 60 * hour, height: height / 60 * hour });
  return <div ref={box} data-week-box="" aria-busy={loading} style={{ "--hour": `${hour}px` } as CSSProperties}>
    <div data-week-heads="" aria-hidden>
      <span />
      {dates.map(date => <span key={date} data-today={date === today || undefined}>{short(date, { weekday: "short" })} <b>{Number(date.slice(8))}</b></span>)}
    </div>
    <div data-week-grid="">
      <div data-week-hours="" aria-hidden>
        {hours.slice(1).map(from => <span key={from} hidden={dates.includes(today) && Math.abs(from - minute) / 60 * hour < 16} style={{ top: from / 60 * hour }}>{formatMinute(from, h24).replace(":00 ", " ")}</span>)}
      </div>
      {plan.map(({ date, starts, open }, day) => <div key={date} role="group" aria-label={`${formatDay(date)}${starts.length ? "" : ", nothing free"}`} data-week-day="">
        {open.map(({ from, to }) => <i key={from} style={place(from, to - from)} />)}
        {starts.map(({ start, minute: from, height, side }, index) => {
          const begin = new Date(start), end = new Date(begin.getTime() + durationMinutes * 60_000);
          return <button key={start} type="button" data-start={start} data-side={side} tabIndex={start === focusable ? 0 : -1} style={place(from, height)}
            aria-label={`Choose ${formatDay(date)}, ${formatTimeInTimezone(begin, timezone, h24)}`} onFocus={() => setAt(start)} onKeyDown={event => move(event, day, index)} onClick={() => onChoose(start, date)}>
            <span style={{ height: durationMinutes / 60 * hour }}>{formatTimeSpan(begin, end, timezone, h24)}</span>
          </button>;
        })}
      </div>)}
      {dates.includes(today) && <div data-week-now="" aria-hidden style={{ top: minute / 60 * hour }}><span>{formatMinute(minute, h24)}</span></div>}
    </div>
  </div>;
}
