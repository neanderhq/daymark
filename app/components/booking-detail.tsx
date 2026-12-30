"use client";

import type { ReactNode } from "react";
import type { BookingRecord } from "../../server/booking-records";
import { formatInstant, formatSpan, zoneName } from "../../server/timezone";
import { BookingActions, type BookingMode } from "./booking-confirmation-actions";
import { InitialsAvatar } from "./initials-avatar";
import { Status, type Tone } from "./ui";

export type { BookingRecord };
export type BookingRules = { username: string | null; horizonDays: number };

const states: Record<BookingRecord["state"], { tone: Tone; label: string }> = {
  upcoming: { tone: "success", label: "Confirmed" }, now: { tone: "info", label: "Happening now" },
  past: { tone: "neutral", label: "Finished" }, cancelled: { tone: "critical", label: "Cancelled" },
};
export const BookingStatus = ({ state }: { state: BookingRecord["state"] }) => <Status tone={states[state].tone}>{states[state].label}</Status>;

const sent: Record<BookingRecord["emails"][number]["status"], string> = {
  accepted: "Sent", pending: "Waiting to be sent", failed: "Not sent. Tell them yourself.", unknown: "May not have arrived",
  unconfigured: "Not sent. This app can’t send emails yet.", limited: "Not sent. Too many emails today.", superseded: "Replaced by a newer one",
};

export const Place = ({ place }: { place: string }) => /^https?:\/\/\S+$/i.test(place) ? <a data-link="" href={place} target="_blank" rel="noreferrer">{place}</a> : <>{place}</>;

export function Person({ name, email, note }: { name: string; email: string; note?: ReactNode }) {
  return <div data-person=""><InitialsAvatar id={email} name={name} size="small" /><div><strong>{name}</strong><span>{email}</span></div>{note}</div>;
}

export function Facts({ items }: { items: [string, ReactNode][] }) {
  return <dl data-facts="">{items.filter(([, value]) => value).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}

/** Everything about one booking. The drawer over the list and the full page show the same. */
export function BookingDetail({ record, timezone, rules, mode }: { record: BookingRecord; timezone: string; rules: BookingRules; mode?: BookingMode }) {
  const start = new Date(record.start), end = new Date(record.end), { guest } = record;
  const elsewhere = zoneName(guest.timezone, start) !== zoneName(timezone, start);
  return <div data-booking-detail="">
    <Person name={guest.name} email={guest.email} note={<BookingStatus state={record.state} />} />
    <Facts items={[
      ["When", <>{formatSpan(start, end, timezone)}<small>{zoneName(timezone, start)}</small></>],
      ["For the guest", elsewhere && <>{formatSpan(start, end, guest.timezone)}<small>{zoneName(guest.timezone, start)}</small></>],
      ["Where", record.place ? <Place place={record.place} /> : "No place set. Tell the guest where to meet."],
      ["About", record.description],
      ["Cancelled by", record.cancelledBy && (record.cancelledBy === "host" ? "You" : guest.name)],
      ["Reason", record.reason],
      ["Earlier times", record.earlier.length > 0 && <ul>{record.earlier.map((time, index) => <li key={index}>{formatInstant(new Date(time), timezone)}</li>)}</ul>],
    ]} />
    {record.state === "upcoming" && <BookingActions key={mode} initial={mode} authorization={{ kind: "host", bookingId: record.id }} username={record.source === "one-off" ? null : rules.username}
      eventSlug={record.eventSlug ?? ""} durationMinutes={Math.round((end.getTime() - start.getTime()) / 60_000)} timezone={timezone} horizonDays={record.source === "poll" ? null : rules.horizonDays} />}
    {record.answers.length > 0 && <section><h3>Answers</h3><Facts items={record.answers.map(({ question, answer }) => [question, answer])} /></section>}
    {record.attendees.length > 0 && <section><h3>Also attending</h3>{record.attendees.map(person => <Person key={person.email} {...person} />)}</section>}
    {record.emails.length > 0 && <section><h3>Emails about this meeting</h3><Facts items={record.emails.map(({ audience, recipient, status }) => [audience === "host" ? "You" : recipient, sent[status]])} /></section>}
  </div>;
}
