"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Plus, Users } from "lucide-react";
import { Switch } from "../../../components/ui/switch";
import { PageHeading } from "../app-shell";
import { Confirm } from "../confirm-action";
import { CopyButton, copyLink } from "../copy-button";
import { DurationField } from "../duration-field";
import { FormDrawer, SaveFoot, useNewer, useSave } from "../form-drawer";
import { LeaveGuard } from "../leave-guard";
import { SlideMark } from "../motion";
import { notify } from "../notices";
import { RowMenu } from "../row-menu";
import { send, words } from "../send";
import { Button, EmptyState, Input, Status, TextArea } from "../ui";

export type EventRecord = { id: string; name: string; description: string | null; durationMinutes: number; location: string | null; slug: string; active: boolean; requireEmailCode: boolean; bringsOthers: boolean; team: boolean; isDefault: boolean; updatedAt: string; /** Who had it before, until the place is checked and saved. */ from: string | null; /** Booked and still to come. */ meetings: number };
/** What a colleague shows to the team. */
export type TeamEvent = { id: string; name: string; description: string | null; durationMinutes: number; slug: string; active: boolean; requireEmailCode: boolean; bringsOthers: boolean; username: string | null; host: { id: string; name: string } };

const ending = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
const fields = ({ name, description, durationMinutes, location, slug, active, requireEmailCode, bringsOthers, team }: EventRecord) => ({ name, description, durationMinutes, location, slug, active, requireEmailCode, bringsOthers, team });

export function EventTypes({ events, username, origin, canSendEmail, team, together }: { canSendEmail: boolean; team: TeamEvent[]; /** Whether anybody else is in the workspace. */ together: boolean; events: EventRecord[]; username: string | null; origin: string }) {
  const router = useRouter(), params = useSearchParams(), wanted = params.get("page"), copied = params.get("copy"), showsTeam = together && params.get("view") === "team";
  const [removing, setRemoving] = useState<EventRecord>();
  const open = wanted === "new";
  const base = `/dashboard/event-type${showsTeam ? "?view=team" : ""}`;
  const show = (page: string) => window.history.pushState(null, "", `${base}${showsTeam ? "&" : "?"}page=${page}`);
  const close = () => window.history.replaceState(null, "", base);
  const theirs = team.find(event => event.id === copied), source = theirs ? { ...theirs, location: null, team: false } : events.find(event => event.id === copied);
  const path = (event: EventRecord) => username ? `/${username}/${event.slug}` : "";

  async function change(event: EventRecord) {
    try {
      await send("/api/event-type", "PATCH", { ...fields(event), active: !event.active, id: event.id, savedAt: event.updatedAt });
      notify(event.active ? `Guests can no longer book ${event.name}.` : `Guests can book ${event.name} again.`);
    } catch (error) { notify(words(error)); }
    router.refresh();
  }

  return <>
    <PageHeading title="Event types" description={showsTeam ? "What your colleagues show to the team. Their links lead to them." : "The kinds of meetings guests can book. Open one to choose its hours, limits and questions."}>
      <Button type="button" onClick={() => show("new")}><Plus aria-hidden />New event type</Button>
    </PageHeading>
    {together && <div data-list-tools=""><nav data-segments="" data-slide-track="" aria-label="Whose event types">
      <SlideMark className="" />
      <Link href="/dashboard/event-type" scroll={false} aria-current={showsTeam ? undefined : "page"}>Yours</Link>
      <Link href="/dashboard/event-type?view=team" scroll={false} aria-current={showsTeam ? "page" : undefined}>Team</Link>
    </nav></div>}
    {showsTeam ? <TeamEvents events={team} origin={origin} copy={id => show(`new&copy=${encodeURIComponent(id)}`)} /> : <div data-table-frame="" data-list="" role="region" aria-label="Event types">
      <table>
        <thead><tr>
          <th scope="col" data-list-count="">{events.length} {events.length === 1 ? "event type" : "event types"}</th>
          <th scope="col" data-wide="">Length</th><th scope="col" data-wide="">Where</th>{together && <th scope="col" data-wide="">Team</th>}<th scope="col">Booking</th><th scope="col" data-link-column=""><span className="sr-only">Link</span></th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>{events.map(event => <tr key={event.id}>
          <td><Link data-row-open="" href={`/dashboard/event-type/${event.id}`}>{event.name}</Link>
            {event.description && <span data-wide="" data-clamp="">{event.description}</span>}{events.some(other => other !== event && other.name === event.name) && <span>/{event.slug}</span>}<span data-narrow="">{event.durationMinutes} minutes</span>{event.from && <span data-narrow="">Check the place</span>}</td>
          <td data-wide="">{event.durationMinutes} minutes</td>
          <td data-wide="">{event.location ?? "No place set"}{event.from && <small data-clash="">Check it, it was {event.from}’s</small>}</td>
          {together && <td data-wide="">{event.team ? "Shown" : "Not shown"}</td>}
          <td>{event.active ? <Status tone="success">Open</Status> : <Status tone="neutral">Paused</Status>}</td>
          <td data-link-column=""><CopyButton icon value={path(event) && origin + path(event)} disabled={!event.active} name={event.name} /></td>
          <td data-menu=""><RowMenu name={event.name} actions={[
            { label: "Edit", href: `/dashboard/event-type/${event.id}` },
            event.active && !!username && { label: "Copy link", onSelect: () => copyLink(origin + path(event)) },
            event.active && !!username && { label: "Open booking page", href: path(event) },
            event.isDefault && event.active && { label: "Make a link for one booking", href: "/dashboard/links?new=once" },
            { label: "Make a copy", onSelect: () => show(`new&copy=${encodeURIComponent(event.id)}`) },
            { label: event.active ? "Pause booking" : "Open for booking", onSelect: () => void change(event) },
            { label: "Delete event type", destructive: true, onSelect: () => events.length > 1 ? setRemoving(event) : notify("This is your only event type. Add another one first, or pause it.", "info") },
          ]} /></td>
        </tr>)}</tbody>
      </table>
    </div>}
    {open && <NewEvent key={`new ${copied}`} together={together} source={source} from={theirs?.host.name} copyOf={source && copied!} taken={events.map(event => event.slug)} address={`${origin.replace(/^https?:\/\//, "")}/${username ?? "your-name"}`} canSendEmail={canSendEmail} close={close} done={() => { if (showsTeam) router.push("/dashboard/event-type"); else close(); }} />}
    <Confirm open={!!removing} title={`Delete ${removing?.name ?? "this event type"}?`} action="Delete event type" onClose={() => setRemoving(undefined)}
      description={`${removing?.isDefault ? "Its link and its unused links for one booking stop" : "Its link stops"} working. ${!removing?.meetings ? "Past meetings stay in Bookings." : removing.meetings === 1 ? "The meeting that is booked stays." : `The ${removing.meetings} meetings that are booked stay.`} This cannot be undone.`}
      onConfirm={async () => { await send("/api/event-type", "DELETE", { id: removing!.id }); notify("Event type deleted."); router.refresh(); }} />
  </>;
}

/** Pages of colleagues. Their link leads to them, and a copy leads to you. */
function TeamEvents({ events, origin, copy }: { events: TeamEvent[]; origin: string; copy: (id: string) => void }) {
  const link = (event: TeamEvent) => event.username ? `${origin}/${event.username}/${event.slug}` : "";
  return <div data-table-frame="" data-list="" role="region" aria-label="Event types of the team">
    <table>
      <thead><tr>
        <th scope="col" data-list-count="">{events.length} {events.length === 1 ? "event type" : "event types"}</th>
        <th scope="col" data-wide="">With</th><th scope="col" data-wide="">Length</th><th scope="col">Booking</th><th scope="col" data-link-column=""><span className="sr-only">Link</span></th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
      </tr></thead>
      <tbody>{events.map(event => <tr key={event.id}>
        <td><strong data-row-name="">{event.name}</strong>{event.description && <span data-wide="" data-clamp="">{event.description}</span>}<span data-narrow="">{event.host.name}, {event.durationMinutes} minutes</span></td>
        <td data-wide="">{event.host.name}</td>
        <td data-wide="">{event.durationMinutes} minutes</td>
        <td>{event.active ? <Status tone="success">Open</Status> : <Status tone="neutral">Paused</Status>}</td>
        <td data-link-column=""><CopyButton icon value={link(event)} disabled={!event.active} name={event.name} /></td>
        <td data-menu=""><RowMenu name={`${event.name}, ${event.host.name}`} actions={[
          event.active && !!event.username && { label: "Copy link", onSelect: () => copyLink(link(event)) },
          event.active && !!event.username && { label: "Open booking page", href: `/${event.username}/${event.slug}` },
          { label: "Make a copy for yourself", onSelect: () => copy(event.id) },
        ]} /></td>
      </tr>)}</tbody>
    </table>
    {!events.length && <EmptyState icon={<Users aria-hidden="true" />} title="Nothing shown to the team yet" description="Colleagues can turn on “Show to the team” in an event type. You can then send its link or make a copy." />}
  </div>;
}

/** An ending no other event type has: "call", "call-2", "call-3". */
function freeEnding(wanted: string, taken: string[]) {
  let slug = wanted;
  for (let number = 2; taken.includes(slug); number++) slug = `${wanted.slice(0, 60)}-${number}`;
  return slug;
}

type EventDraft = { name: string; description: string; duration: string; location: string; slug: string; active: boolean; requireEmailCode: boolean; bringsOthers: boolean; team: boolean };
const draftOf = (event: EventRecord): EventDraft => ({ name: event.name, description: event.description ?? "", duration: String(event.durationMinutes), location: event.location ?? "", slug: event.slug, active: event.active, requireEmailCode: event.requireEmailCode, bringsOthers: event.bringsOthers, team: event.team });
const sent = ({ duration, ...draft }: EventDraft) => ({ ...draft, durationMinutes: Number(duration) });

function EventFields({ event, form, set, name, slug, slugError, hint, together, address, canSendEmail, asked }: {
  event?: EventRecord; form: EventDraft; set: (change: Partial<EventDraft>) => void; /** When the name or the ending changes more than itself. */ name?: (text: string) => void; slug?: (text: string) => void; slugError?: string; hint?: string;
  together: boolean; /** The link without its end. */ address: string; canSendEmail: boolean; /** Whether it asks for a code already. */ asked: boolean;
}) {
  return <>
    <Input id="event-name" label="Name" maxLength={80} required value={form.name} onChange={({ target }) => name ? name(target.value) : set({ name: target.value })} />
    <DurationField id="event-duration" value={form.duration} onChange={duration => set({ duration })} />
    <Input id="event-location" label="Where" optional maxLength={500} hint={event?.from && event.location ? `This was ${event.from}’s place. Check it, change it if you need to, and save.` : `${hint ?? ""}A video link, a phone number or an address. Guests see it when they book and in their emails.`} value={form.location} onChange={({ target }) => set({ location: target.value })} />
    <TextArea id="event-description" label="Description" optional rows={4} maxLength={2000} value={form.description} onChange={({ target }) => set({ description: target.value })} />
    {event && !event.isDefault
      ? <div data-field=""><span>Link</span><p data-plain="">{address}/{event.slug}</p><p>The link stays as it is, so links you already shared keep working.</p></div>
      : <Input id="event-slug" label="End of the link" maxLength={64} required spellCheck={false} autoCapitalize="none" error={slugError} hint={<>{address}/<b>{form.slug || "…"}</b></>}
        value={form.slug} onChange={({ target }) => slug ? slug(target.value) : set({ slug: target.value })} />}
    <label data-switch="" htmlFor="event-active"><span>Open for booking<small>Turn it off to pause the link.</small></span><Switch id="event-active" checked={form.active} onCheckedChange={active => set({ active })} /></label>
    {(together || form.team) && <label data-switch="" htmlFor="event-team"><span>Show to the team<small>Colleagues can send its link and make a copy. They don’t see who booked.</small></span><Switch id="event-team" checked={form.team} onCheckedChange={team => set({ team })} /></label>}
    <label data-switch="" htmlFor="event-code"><span>Ask for an email code<small>{canSendEmail ? "Guests confirm their address with six digits before the meeting is booked."
      : form.requireEmailCode ? "This app can’t send emails, so guests can’t book this right now. Turn it off to let them book." : "This app can’t send emails yet, so there is no code to ask for."}</small></span>
      <Switch id="event-code" disabled={!canSendEmail && !form.requireEmailCode && !asked} checked={form.requireEmailCode} onCheckedChange={requireEmailCode => set({ requireEmailCode })} /></label>
    <label data-switch="" htmlFor="event-others"><span>Guests can bring others<small>{canSendEmail ? "Up to five people, who get the emails about the meeting too. The guest confirms their own address with a code first."
      : "This app can’t send emails yet, so guests can’t bring others for now."}</small></span>
      <Switch id="event-others" disabled={!canSendEmail} checked={form.bringsOthers && canSendEmail} onCheckedChange={bringsOthers => set({ bringsOthers })} /></label>
  </>;
}

function NewEvent({ source, from, copyOf, together, done: created, taken, address, canSendEmail, close }: { canSendEmail: boolean; /** What it is a copy of. */ source?: Pick<EventRecord, "name" | "description" | "durationMinutes" | "location" | "active" | "requireEmailCode" | "bringsOthers" | "team">; /** The colleague whose event type is copied. */ from?: string; copyOf?: string; together: boolean; /** Where to go once it is saved. */ done: () => void; taken: string[]; address: string; close: () => void }) {
  const router = useRouter();
  const [start] = useState((): EventDraft => {
    const name = from ? source!.name : source ? `Copy of ${source.name}`.slice(0, 80).trim() : "";
    return { name, description: source?.description ?? "", duration: String(source?.durationMinutes ?? 30), location: source?.location ?? "", slug: freeEnding(ending(name), taken), active: from ? true : source?.active ?? true, requireEmailCode: (source?.requireEmailCode ?? false) && (!from || canSendEmail), bringsOthers: (source?.bringsOthers ?? false) && canSendEmail, team: false };
  });
  const [form, setForm] = useState(start), [ownSlug, setOwnSlug] = useState(false), [done, setDone] = useState(false);
  const set = (change: Partial<EventDraft>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    await send("/api/event-type", "POST", { ...sent(form), ...(copyOf ? { copyOf } : {}) });
    setDone(true); created(); notify("Event type created."); router.refresh();
  });
  return <FormDrawer open close={close} title="New event type" save={save} unsaved={!done && JSON.stringify(form) !== JSON.stringify(start)} action="Create event type" shown={["slug"]}>
    <EventFields form={form} set={set} name={name => set({ name, ...(ownSlug ? {} : { slug: ending(name) && freeEnding(ending(name), taken) }) })} slug={slug => { setOwnSlug(true); set({ slug }); }} slugError={save.errorFor("slug")}
      hint={from && `Not copied, because it is where guests meet ${from}. `} together={together} address={address} canSendEmail={canSendEmail} asked={start.requireEmailCode} />
    {source && <p data-note="">{from ? "Its questions are copied too. Hours and limits are your usual ones, with a reminder a day and an hour before." : "Its hours, limits, questions and reminders are copied too."}</p>}
  </FormDrawer>;
}

/** The first section of an event type’s own page. */
export function EventDetails({ event, together, address, canSendEmail }: { event: EventRecord; together: boolean; address: string; canSendEmail: boolean }) {
  const router = useRouter();
  const [form, setForm] = useState(() => draftOf(event)), [kept, setKept] = useState(form), [savedAt, setSavedAt] = useState(event.updatedAt);
  const unsaved = JSON.stringify(form) !== JSON.stringify(kept);
  useNewer(event, unsaved, () => { setForm(draftOf(event)); setKept(draftOf(event)); setSavedAt(event.updatedAt); });
  const set = (change: Partial<EventDraft>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    const page = await send<{ updatedAt: string } & Pick<EventRecord, "name" | "description" | "location" | "slug">>("/api/event-type", "PATCH", { ...sent(form), id: event.id, savedAt });
    // Spaces around the text are gone once it is saved.
    const next = { ...form, name: page.name, description: page.description ?? "", location: page.location ?? "", slug: page.slug };
    setForm(next); setKept(next); setSavedAt(page.updatedAt); notify("Event type saved."); router.refresh();
  });
  return <form data-panel="" aria-labelledby="section-title" onSubmit={save.submit}>
    <LeaveGuard unsaved={unsaved} />
    <div data-form="" data-record-page=""><EventFields event={event} form={form} set={set} slugError={save.errorFor("slug")} together={together} address={address} canSendEmail={canSendEmail} asked={kept.requireEmailCode} /></div>
    <SaveFoot save={save} unsaved={unsaved} ready={unsaved || !!(event.from && event.location)} action="Save" />
  </form>;
}
