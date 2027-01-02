"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { BookingRecord } from "../../server/booking-records";
import { formatInstant, formatSpan, zoneName } from "../../server/timezone";
import { BookingActions, type BookingMode } from "./booking-confirmation-actions";
import { FormWindow, useSave } from "./form-drawer";
import { InitialsAvatar } from "./initials-avatar";
import { notify } from "./notices";
import { listed, span } from "./reminder-words";
import { send } from "./send";
import { Input, Status, type Tone } from "./ui";

export type { BookingRecord };

function ChangePlace({ record, canSendEmail, close }: { record: BookingRecord; canSendEmail: boolean; close: () => void }) {
  const router = useRouter(), before = record.place ?? "", [place, setPlace] = useState(before), id = `place-${record.id}`;
  const people = record.attendees.length + 1;
  const save = useSave(async () => {
    await send(`/api/bookings/${record.id}/place`, "POST", { location: place }, "The place could not be changed. Try again.");
    close(); notify("Place changed."); router.refresh();
  });
  return <FormWindow open close={close} title={before ? "Change the place" : "Add a place"} save={save} unsaved={place !== before} action="Save"
    description={`Only for this meeting. ${!canSendEmail ? `This app can’t send emails yet, so tell ${people === 1 ? record.guest.name : `all ${people} guests`} yourself.`
      : `${people === 1 ? `${record.guest.name} gets` : `All ${people} guests get`} an email with a new calendar file.`}`}>
    <Input id={id} label="Where" optional maxLength={500} autoComplete="off" hint="A video link, a phone number or an address." value={place} onChange={({ target }) => { save.clear(); setPlace(target.value); }} />
  </FormWindow>;
}
export type BookingRules = { username: string | null; horizonDays: number; canSendEmail: boolean; /** Only when these are a colleague’s bookings. */ colleague?: { name: string; manage: boolean } };

const states: Record<BookingRecord["state"], { tone: Tone; label: string }> = {
  upcoming: { tone: "success", label: "Confirmed" }, now: { tone: "info", label: "Happening now" },
  past: { tone: "neutral", label: "Finished" }, cancelled: { tone: "critical", label: "Cancelled" },
};
export const BookingStatus = ({ state }: { state: BookingRecord["state"] }) => <Status tone={states[state].tone}>{states[state].label}</Status>;

const sent: Record<BookingRecord["emails"][number]["status"], string> = {
  accepted: "Sent", pending: "Waiting to be sent", failed: "Not sent. Tell them yourself.", unknown: "May not have arrived",
  unconfigured: "Not sent. This app can’t send emails yet.", limited: "Not sent. Too many emails today.", superseded: "Replaced by a newer one",
};

/** What became of one reminder, or when it goes out. */
function reminderNow({ status, at, sent, deliveries, retryAt, host }: BookingRecord["reminders"][number], off: boolean, timezone: string, you: string, others: boolean) {
  if (sent) {
    const missed = Object.keys(deliveries).filter(to => deliveries[to] === "refused"), all = Object.keys(deliveries).length;
    const open = Object.values(deliveries).includes("unknown");
    if (missed.length) {
      const some = missed.length < all, who = !some ? "" : ` to ${listed([...(missed.includes("guest") ? ["the guest"] : []), ...(missed.some(to => to !== "guest" && to !== "host") ? ["somebody the guest brought"] : []), ...(missed.includes("host") ? [you] : [])])}`;
      return `Not sent${who}${retryAt && new Date(retryAt).getTime() > Date.now() - 120_000 ? " yet" : ""}. The email service refused it.${retryAt && new Date(retryAt).getTime() > Date.now() - 120_000 ? ` The next try is at ${formatInstant(new Date(retryAt), timezone)}.` : ""}`;
    }
    return !open ? "Sent" : new Date(sent).getTime() > Date.now() - 120_000 ? "Being sent" : "May not have arrived";
  }
  if (status === "unconfigured") return "Not sent. This app can’t send emails yet.";
  if (status === "too-soon") return "Not sent. It was too late for this one.";
  if (status === "failed") return "May not arrive";
  if (new Date(at).getTime() < Date.now() - 600_000) return "Not sent";
  const guest = off ? "The guest turned reminders off." : status === "limited" ? "Too many emails today for the guest." : "";
  if (guest && others) return `${formatInstant(new Date(at), timezone)}, to the people the guest brought${host ? ` and ${you}` : ""}. ${guest}`;
  if (guest && !host) return `Not sent. ${guest}`;
  if (others) return `${formatInstant(new Date(at), timezone)}, to all guests${host ? ` and ${you}` : ""}`;
  return `${formatInstant(new Date(at), timezone)}, to ${guest ? `${you} only. ${guest}` : host ? `the guest and ${you}` : "the guest"}`;
}

export const Place = ({ place }: { place: string }) => /^https?:\/\/\S+$/i.test(place) ? <a data-link="" href={place} target="_blank" rel="noreferrer">{place}</a> : <>{place}</>;

export function Person({ name, email, note }: { name: string; email: string; note?: ReactNode }) {
  return <div data-person=""><InitialsAvatar id={email} name={name} size="small" /><div><strong>{name}</strong>{name !== email && <span>{email}</span>}</div>{note}</div>;
}

export function Facts({ items }: { items: [string, ReactNode][] }) {
  return <dl data-facts="">{items.filter(([, value]) => value).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}

/** Everything about one booking. The drawer over the list and the full page show the same. */
export function BookingDetail({ record, timezone, rules, mode }: { record: BookingRecord; timezone: string; rules: BookingRules; mode?: BookingMode }) {
  const start = new Date(record.start), end = new Date(record.end), { guest } = record;
  const [placing, setPlacing] = useState(mode === "place");
  const change = record.state === "upcoming" && (!rules.colleague || rules.colleague.manage), host = rules.colleague?.name ?? "You";
  const elsewhere = zoneName(guest.timezone, start) !== zoneName(timezone, start);
  return <div data-booking-detail="">
    <Person name={guest.name} email={guest.email} note={<BookingStatus state={record.state} />} />
    <Facts items={[
      ["When", <>{formatSpan(start, end, timezone)}<small>{zoneName(timezone, start)}</small></>],
      ["At the same time", record.clashes.length > 0 && <ul>{record.clashes.map(({ id, title, guest: name, start, end }) => <li key={id}><Link data-link="" href={`/dashboard/bookings/${id}`}>{title} with {name}</Link><small>{formatSpan(new Date(start), new Date(end), timezone)}</small></li>)}</ul>],
      ["For the guest", elsewhere && <>{formatSpan(start, end, guest.timezone)}<small>{zoneName(guest.timezone, start)}</small></>],
      ["Where", <>{record.place ? <Place place={record.place} /> : change ? "No place set. Tell the guest where to meet." : "No place set."}
        {change && <div><button type="button" data-link="" onClick={() => setPlacing(true)}>{record.place ? "Change place" : "Add a place"}</button></div>}</>],
      ["About", record.description],
      ["Cancelled by", record.cancelledBy && (record.cancelledBy === "host" ? host : guest.name)],
      ["Reason", record.reason],
      ["Earlier times", record.earlier.length > 0 && <ul>{record.earlier.map((time, index) => <li key={index}>{formatInstant(new Date(time), timezone)}</li>)}</ul>],
    ]} />
    {change && <BookingActions key={mode} initial={mode} authorization={{ kind: "host", bookingId: record.id }} also={!record.attendees.length ? undefined : record.brought ? "brought" : "guests"} username={record.source === "one-off" ? null : rules.username}
      eventSlug={record.eventSlug ?? ""} durationMinutes={Math.round((end.getTime() - start.getTime()) / 60_000)} timezone={timezone} horizonDays={record.source === "poll" ? null : record.horizonDays ?? rules.horizonDays} />}
    {placing && change && <ChangePlace record={record} canSendEmail={rules.canSendEmail} close={() => setPlacing(false)} />}
    {rules.colleague && !change && record.state === "upcoming" && <p data-field-note="">Only {rules.colleague.name} can move or cancel this meeting.</p>}
    {record.answers.length > 0 && <section><h3>Answers</h3><Facts items={record.answers.map(({ question, answer }) => [question, answer])} /></section>}
    {record.attendees.length > 0 && <section><h3>{record.brought ? "Added by the guest" : "Also attending"}</h3>{record.attendees.map(person => <Person key={person.email} {...person} />)}</section>}
    {record.emails.length > 0 && <section><h3>Emails about this meeting</h3><Facts items={record.emails.map(({ audience, recipient, status }) => [audience === "host" ? host : recipient, sent[status]])} /></section>}
    {record.state !== "cancelled" && record.reminders.length > 0 && <section><h3>Reminders</h3><Facts items={record.reminders.map(reminder => [`${span(reminder.minutes)} before`, reminderNow(reminder, record.remindersOff, timezone, rules.colleague?.name ?? "you", record.brought)])} /></section>}
  </div>;
}
