"use client";

import { Plus, X } from "lucide-react";
import { addDaysToDateString, formatDay, getDateInTimezone, getWeekdayOfDateString, zoneName, zonedWallTimeToUtc } from "../../server/timezone";
import { Button as IconButton } from "../../components/ui/button";
import { DatePicker } from "./date-picker";
import { Tip } from "./tip";
import { Button, TimeChoice } from "./ui";

export type Offer = { date: string; minute: number };

function workday(date: string) {
  let next = addDaysToDateString(date, 1);
  while ([0, 6].includes(getWeekdayOfDateString(next))) next = addDaysToDateString(next, 1);
  return next;
}
export function firstOffers(timezone: string, count: number): Offer[] {
  const offers: Offer[] = [];
  for (let date = getDateInTimezone(new Date(), timezone); offers.length < count;) offers.push({ date: date = workday(date), minute: 600 });
  return offers;
}

/** The moments behind the rows, or what is wrong with them in words for the person. */
export function readOffers(offers: Offer[], timezone: string): { times: string[]; problem?: never } | { times?: never; problem: string } {
  const times: number[] = [];
  for (const { date, minute } of offers) {
    const time = zonedWallTimeToUtc(date, minute, timezone);
    if (!time) return { problem: `The clocks change on ${formatDay(date)}, so that time does not exist. Choose another one.` };
    if (time.getTime() <= Date.now()) return { problem: "One of the times is already over. Choose a later one." };
    times.push(time.getTime());
  }
  if (new Set(times).size !== times.length) return { problem: "Two of the times are the same. Change or remove one." };
  return { times: times.sort((a, b) => a - b).map(time => new Date(time).toISOString()) };
}

export function OfferedTimes({ offers, onChange, timezone, least, most }: { offers: Offer[]; onChange: (offers: Offer[]) => void; timezone: string; least: number; most: number }) {
  const today = getDateInTimezone(new Date(), timezone);
  const set = (index: number, change: Partial<Offer>) => onChange(offers.map((offer, at) => at === index ? { ...offer, ...change } : offer));
  return <fieldset data-field="">
    <legend>Times to offer</legend>
    <p>{least > 1 ? `At least ${least}, in ` : "In "}{zoneName(timezone)}. Guests see them in their own time.</p>
    <ul data-rows="">{offers.map((offer, index) => <li key={index}>
      <DatePicker label={`Day ${index + 1}`} value={offer.date} min={today} format={formatDay} onChange={date => set(index, { date })} />
      <TimeChoice label={`Time ${index + 1}`} value={offer.minute} onChange={minute => set(index, { minute })} />
      <Tip label="Remove"><IconButton type="button" variant="ghost" size="icon" aria-label={`Remove time ${index + 1}`} disabled={offers.length <= least} onClick={() => onChange(offers.filter((_, at) => at !== index))}><X aria-hidden /></IconButton></Tip>
    </li>)}</ul>
    <Button type="button" variant="secondary" disabled={offers.length >= most} onClick={() => { const last = offers.at(-1)!; onChange([...offers, { ...last, date: workday(last.date) }]); }}><Plus aria-hidden />Add a time</Button>
  </fieldset>;
}
