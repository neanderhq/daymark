"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Plus, X } from "lucide-react";
import { Button as IconButton } from "../../../components/ui/button";
import { Input as TextField } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { formatInstant, formatSpan, zoneName } from "../../../server/timezone";
import { PageHeading, PanelHeading } from "../app-shell";
import { Facts, Person, Place } from "../booking-detail";
import { CopyButton } from "../copy-button";
import { FormDrawer, useSave } from "../form-drawer";
import { notify } from "../notices";
import { RowMenu } from "../row-menu";
import { send, words } from "../send";
import { SidePanel } from "../side-panel";
import { Tip } from "../tip";
import { Button, Input, Status } from "../ui";
import { DeletePoll, PollStatus } from "./polls";

type Voter = { name: string; email: string };
type Result = { id: string; startUtc: string; voteCount: number; voters: Voter[]; conflictsWithBooking: boolean };
type Poll = { id: string; title: string; description: string | null; location: string | null; durationMinutes: number; token: string; showVotes: boolean; status: "open" | "closed"; createdAt: string; booking: { id: string; startUtc: string; status: "active" | "cancelled" } | null };

export function PollDetail({ poll, results, votesTruncated, timezone, origin }: { poll: Poll; results: Result[]; votesTruncated: boolean; timezone: string; origin: string }) {
  const router = useRouter(), url = `${origin}/polls/${poll.token}`, open = poll.status === "open" && !poll.booking;
  const [show, setShow] = useState(poll.showVotes), [changing, setChanging] = useState(false), [error, setError] = useState("");
  const [removing, setRemoving] = useState(false), [booking, setBooking] = useState<Result>();
  const most = Math.max(0, ...results.map(result => result.voteCount));
  const when = (start: string) => formatSpan(new Date(start), new Date(Date.parse(start) + poll.durationMinutes * 60_000), timezone);

  async function change(next: boolean) {
    setShow(next); setChanging(true); setError("");
    try { await send(`/api/polls/${poll.id}/show-votes`, "PUT", { showVotes: next }); router.refresh(); }
    catch (failure) { setShow(!next); setError(words(failure)); } finally { setChanging(false); }
  }

  return <>
    <PageHeading title={poll.title} status={<PollStatus status={poll.status} booked={!!poll.booking} />} description={poll.description}>
      {poll.booking && <IconButton asChild data-action="primary"><Link href={`/dashboard/bookings/${poll.booking.id}`}>Open booking</Link></IconButton>}
      {!poll.booking && <RowMenu name={poll.title} actions={[{ label: "Open voting page", href: `/polls/${poll.token}` }, { label: "Delete poll", destructive: true, onSelect: () => setRemoving(true) }]} />}
    </PageHeading>
    <div data-with-side="">
      <section data-panel="" aria-labelledby="times-title">
        <PanelHeading id="times-title" title="Times and votes" description={`In ${zoneName(timezone)}.${votesTruncated ? " Only the first 100 voters are shown here and invited when you book." : ""}`} />
        <ul data-panel-list="">{results.map(result => {
          const booked = poll.booking && Date.parse(poll.booking.startUtc) === Date.parse(result.startUtc);
          return <li key={result.id}>
            <div data-grow="">
              <div data-title-line=""><strong><time dateTime={result.startUtc}>{when(result.startUtc)}</time></strong>
                {booked && <Status tone={poll.booking!.status === "cancelled" ? "critical" : "success"}>{poll.booking!.status === "cancelled" ? "Cancelled" : "Booked"}</Status>}
                {open && most > 0 && result.voteCount === most && <Status tone="info">Most votes</Status>}
                {open && result.conflictsWithBooking && <Status tone="warning">You have another meeting</Status>}</div>
              <span>{result.voteCount ? `${result.voteCount} ${result.voteCount === 1 ? "vote" : "votes"}` : "No votes yet"}</span>
              {result.voters.length > 0 && <div data-people="">{result.voters.map(voter => <Person key={voter.email} {...voter} />)}</div>}
            </div>
            {open && <Button type="button" variant="secondary" aria-label={`Book ${when(result.startUtc)}`} onClick={() => setBooking(result)}>Book</Button>}
          </li>;
        })}</ul>
      </section>
      <SidePanel title="About this poll">
          {open && <div data-field=""><span>Link to vote</span><p data-link-box="">{url}</p><div><CopyButton value={url} /></div></div>}
          <Facts items={[["Length", `${poll.durationMinutes} minutes`], ["Where", poll.location && <Place place={poll.location} />], ["Created", formatInstant(new Date(poll.createdAt), timezone)]]} />
          {open && <label data-switch="" htmlFor="show-votes"><span>Show votes to the group<small>Everybody with the link sees who picked which time.</small></span><Switch id="show-votes" checked={show} disabled={changing} onCheckedChange={next => void change(next)} /></label>}
          {error && <p role="alert">{error}</p>}
          {!open && !poll.booking && <p>This poll no longer takes votes.</p>}
      </SidePanel>
    </div>
    <DeletePoll poll={removing ? poll : undefined} onClose={() => setRemoving(false)} after={() => { router.push("/dashboard/polls"); router.refresh(); }} />
    {booking && <BookTime key={booking.id} poll={poll} result={booking} when={when(booking.startUtc)} timezone={timezone} everyone={[...new Map(results.flatMap(result => result.voters).map(voter => [voter.email, voter])).values()]} close={() => setBooking(undefined)} />}
  </>;
}

function BookTime({ poll, result, when, timezone, everyone, close }: { poll: Poll; result: Result; when: string; timezone: string; everyone: Voter[]; close: () => void }) {
  const router = useRouter();
  const [extra, setExtra] = useState<Voter[]>([]), [location, setLocation] = useState(poll.location ?? ""), [done, setDone] = useState(false);
  const set = (index: number, change: Partial<Voter>) => { save.clear(); setExtra(now => now.map((person, at) => at === index ? { ...person, ...change } : person)); };
  const save = useSave(async () => {
    await send(`/api/polls/${poll.id}/book`, "POST", { startUtc: result.startUtc, location, ...(extra.length ? { extraAttendees: extra } : {}) }, "This time could not be booked. Try again.");
    setDone(true); close(); notify("Meeting booked."); router.refresh();
  });
  return <FormDrawer open close={close} title="Book this time" save={save} unsaved={!done && (location !== (poll.location ?? "") || extra.some(person => person.name || person.email))} action="Book meeting" pending="Booking…">
    <Facts items={[["Meeting", poll.title], ["When", <>{when}<small>{zoneName(timezone, new Date(result.startUtc))}</small></>]]} />
    {result.conflictsWithBooking && <p data-note="">You already have a meeting around this time.</p>}
    <Input id="book-location" label="Where" optional maxLength={500} hint="A video link, a phone number or an address. Everybody gets it by email." value={location} onChange={({ target }) => { save.clear(); setLocation(target.value); }} />
    <section data-field=""><span>Who is invited</span>
      <p>{everyone.length ? "Everybody who voted, also for other times." : "Nobody voted yet, so add at least one person."}</p>
      {everyone.map(person => <Person key={person.email} {...person} />)}</section>
    {extra.map((person, index) => <div key={index} data-attendee="" role="group" aria-label={`Added person ${index + 1}`}>
      <TextField aria-label="Name" placeholder="Name" required maxLength={80} autoComplete="off" value={person.name} onChange={({ target }) => set(index, { name: target.value })} />
      <TextField aria-label="Email address" placeholder="Email address" type="email" required maxLength={254} autoComplete="off" value={person.email} onChange={({ target }) => set(index, { email: target.value })} />
      <Tip label="Remove"><IconButton type="button" variant="ghost" size="icon" aria-label={`Remove added person ${index + 1}`} onClick={() => setExtra(now => now.filter((_, at) => at !== index))}><X aria-hidden /></IconButton></Tip>
    </div>)}
    <div><Button type="button" variant="secondary" disabled={extra.length >= 10} onClick={() => setExtra(now => [...now, { name: "", email: "" }])}><Plus aria-hidden />Add a person</Button></div>
  </FormDrawer>;
}
