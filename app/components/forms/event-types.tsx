"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { CircleHelp, Plus, Users } from "lucide-react";
import { Switch } from "../../../components/ui/switch";
import { PageHeading, PanelHeading } from "../app-shell";
import { Confirm } from "../confirm-action";
import { CopyButton, copyLink } from "../copy-button";
import { DurationField } from "../duration-field";
import { FormDrawer, FormWindow, useSave } from "../form-drawer";
import { SlideMark } from "../motion";
import { notify } from "../notices";
import { RowMenu } from "../row-menu";
import { send, words } from "../send";
import { Button, Choice, EmptyState, Field, Input, Status, TextArea, Tick } from "../ui";

export type EventRecord = { id: string; name: string; description: string | null; durationMinutes: number; location: string | null; slug: string; active: boolean; requireEmailCode: boolean; team: boolean; isDefault: boolean; updatedAt: string; /** Booked and still to come. */ meetings: number };
/** What a colleague shows to the team. */
export type TeamEvent = { id: string; name: string; description: string | null; durationMinutes: number; slug: string; active: boolean; requireEmailCode: boolean; username: string | null; host: { id: string; name: string } };
export type QuestionRecord = { id: string; label: string; questionType: "short_text" | "long_text" | "single_choice"; options: string[] | null; required: boolean };

const kinds = [{ value: "short_text", label: "Short answer" }, { value: "long_text", label: "Long answer" }, { value: "single_choice", label: "Pick one of a list" }];
const ending = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
const fields = ({ name, description, durationMinutes, location, slug, active, requireEmailCode, team }: EventRecord) => ({ name, description, durationMinutes, location, slug, active, requireEmailCode, team });

export function EventTypes({ events, questions, username, origin, canSendEmail, team, together }: { canSendEmail: boolean; team: TeamEvent[]; /** Whether anybody else is in the workspace. */ together: boolean; events: EventRecord[]; questions: QuestionRecord[]; username: string | null; origin: string }) {
  const router = useRouter(), params = useSearchParams(), wanted = params.get("page"), copied = params.get("copy"), showsTeam = together && params.get("view") === "team";
  const [removing, setRemoving] = useState<EventRecord>();
  const editing = events.find(event => event.id === wanted), open = wanted === "new" || !!editing;
  const base = `/dashboard/event-type${showsTeam ? "?view=team" : ""}`;
  const show = (page: string) => window.history.pushState(null, "", `${base}${showsTeam ? "&" : "?"}page=${page}`);
  const close = () => window.history.replaceState(null, "", base);
  const theirs = team.find(event => event.id === copied);
  const path = (event: EventRecord) => username ? `/${username}/${event.slug}` : "";

  async function change(event: EventRecord) {
    try {
      await send("/api/event-type", "PATCH", { ...fields(event), active: !event.active, id: event.id, savedAt: event.updatedAt });
      notify(event.active ? `Guests can no longer book ${event.name}.` : `Guests can book ${event.name} again.`);
    } catch (error) { notify(words(error)); }
    router.refresh();
  }

  return <>
    <PageHeading title="Event types" description={showsTeam ? "What your colleagues show to the team. Their links lead to them." : "The kinds of meetings guests can book. All of them use the hours on your Availability page."}>
      <Button type="button" onClick={() => show("new")}><Plus aria-hidden />New event type</Button>
    </PageHeading>
    {together && <div data-list-tools=""><nav data-segments="" data-slide-track="" aria-label="Whose event types">
      <SlideMark className="" />
      <Link href="/dashboard/event-type" scroll={false} aria-current={showsTeam ? undefined : "page"}>Yours</Link>
      <Link href="/dashboard/event-type?view=team" scroll={false} aria-current={showsTeam ? "page" : undefined}>Team</Link>
    </nav></div>}
    {showsTeam ? <TeamEvents events={team} origin={origin} copy={id => show(`new&copy=${encodeURIComponent(id)}`)} /> : <>
    <div data-table-frame="" data-list="" role="region" aria-label="Event types">
      <table>
        <thead><tr>
          <th scope="col" data-list-count="">{events.length} {events.length === 1 ? "event type" : "event types"}</th>
          <th scope="col" data-wide="">Length</th><th scope="col" data-wide="">Where</th>{together && <th scope="col" data-wide="">Team</th>}<th scope="col">Booking</th><th scope="col" data-link-column=""><span className="sr-only">Link</span></th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>{events.map(event => <tr key={event.id}>
          <td><button type="button" data-row-open="" onClick={() => show(event.id)}>{event.name}</button>
            {event.description && <span data-wide="" data-clamp="">{event.description}</span>}<span data-narrow="">{event.durationMinutes} minutes</span></td>
          <td data-wide="">{event.durationMinutes} minutes</td>
          <td data-wide="">{event.location ?? "No place set"}</td>
          {together && <td data-wide="">{event.team ? "Shown" : "Not shown"}</td>}
          <td>{event.active ? <Status tone="success">Open</Status> : <Status tone="neutral">Paused</Status>}</td>
          <td data-link-column=""><CopyButton icon value={path(event) && origin + path(event)} disabled={!event.active} name={event.name} /></td>
          <td data-menu=""><RowMenu name={event.name} actions={[
            { label: "Edit", onSelect: () => show(event.id) },
            event.active && !!username && { label: "Copy link", onSelect: () => copyLink(origin + path(event)) },
            event.active && !!username && { label: "Open booking page", href: path(event) },
            event.isDefault && event.active && { label: "Make a link for one booking", href: "/dashboard/links?new=once" },
            { label: "Make a copy", onSelect: () => show(`new&copy=${encodeURIComponent(event.id)}`) },
            { label: event.active ? "Pause booking" : "Open for booking", onSelect: () => void change(event) },
            { label: "Delete event type", destructive: true, onSelect: () => events.length > 1 ? setRemoving(event) : notify("This is your only event type. Add another one first, or pause it.", "info") },
          ]} /></td>
        </tr>)}</tbody>
      </table>
    </div>
    <Questions questions={questions} />
    </>}
    {open && <EventForm key={`${wanted} ${copied}`} event={editing} together={together} source={wanted !== "new" ? undefined : theirs ? { ...theirs, location: null, team: false } : events.find(event => event.id === copied)} from={theirs?.host.name} taken={events.map(event => event.slug)} username={username} host={origin.replace(/^https?:\/\//, "")} canSendEmail={canSendEmail} close={close} done={() => { if (showsTeam) router.push("/dashboard/event-type"); else close(); }} />}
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

function EventForm({ event, source, from, together, done: created, taken, username, host, canSendEmail, close }: { canSendEmail: boolean; event?: EventRecord; /** What a new one is a copy of. */ source?: Pick<EventRecord, "name" | "description" | "durationMinutes" | "location" | "active" | "requireEmailCode" | "team">; /** The colleague whose event type is copied. */ from?: string; together: boolean; /** Where to go once it is saved. */ done: () => void; taken: string[]; username: string | null; host: string; close: () => void }) {
  const router = useRouter();
  const [start] = useState(() => {
    const like = event ?? source, name = event?.name ?? (from ? source!.name : source ? `Copy of ${source.name}`.slice(0, 80).trim() : "");
    return { name, description: like?.description ?? "", duration: String(like?.durationMinutes ?? 30), location: like?.location ?? "", slug: event?.slug ?? freeEnding(ending(name), taken), active: from ? true : like?.active ?? true, requireEmailCode: (like?.requireEmailCode ?? false) && (!from || canSendEmail), team: event?.team ?? false };
  });
  const [form, setForm] = useState(start), [ownSlug, setOwnSlug] = useState(!!event);
  const [done, setDone] = useState(false);
  const unsaved = !done && JSON.stringify(form) !== JSON.stringify(start);
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    await send("/api/event-type", event ? "PATCH" : "POST", {
      name: form.name, description: form.description, durationMinutes: Number(form.duration), location: form.location, slug: form.slug, active: form.active, requireEmailCode: form.requireEmailCode, team: form.team,
      ...(event ? { id: event.id, savedAt: event.updatedAt } : {}),
    });
    setDone(true); created(); notify(event ? "Event type saved." : "Event type created."); router.refresh();
  });
  return <FormDrawer open close={close} title={event ? "Edit event type" : "New event type"} save={save} unsaved={unsaved} action={event ? "Save" : "Create event type"} shown={["slug"]}>
    <Input id="event-name" label="Name" maxLength={80} required value={form.name} onChange={({ target }) => set({ name: target.value, ...(ownSlug ? {} : { slug: ending(target.value) && freeEnding(ending(target.value), taken) }) })} />
    <DurationField id="event-duration" value={form.duration} onChange={duration => set({ duration })} />
    <Input id="event-location" label="Where" optional maxLength={500} hint={`${from ? `Not copied, because it is where guests meet ${from}. ` : ""}A video link, a phone number or an address. Guests see it when they book and in their emails.`} value={form.location} onChange={({ target }) => set({ location: target.value })} />
    <TextArea id="event-description" label="Description" optional rows={4} maxLength={2000} value={form.description} onChange={({ target }) => set({ description: target.value })} />
    {event && !event.isDefault
      ? <div data-field=""><span>Link</span><p data-plain="">{host}/{username}/{event.slug}</p><p>The link stays as it is, so links you already shared keep working.</p></div>
      : <Input id="event-slug" label="End of the link" maxLength={64} required spellCheck={false} autoCapitalize="none" error={save.errorFor("slug")} hint={<>{host}/{username ?? "your-name"}/<b>{form.slug || "…"}</b></>}
        value={form.slug} onChange={({ target }) => { setOwnSlug(true); set({ slug: target.value }); }} />}
    <label data-switch="" htmlFor="event-active"><span>Open for booking<small>Turn it off to pause the link.</small></span><Switch id="event-active" checked={form.active} onCheckedChange={active => set({ active })} /></label>
    {(together || form.team) && <label data-switch="" htmlFor="event-team"><span>Show to the team<small>Colleagues can send its link and make a copy. They don’t see who booked.</small></span><Switch id="event-team" checked={form.team} onCheckedChange={team => set({ team })} /></label>}
    <label data-switch="" htmlFor="event-code"><span>Ask for an email code<small>{canSendEmail ? "Guests confirm their address with six digits before the meeting is booked."
      : form.requireEmailCode ? "This app can’t send emails, so guests can’t book this right now. Turn it off to let them book." : "This app can’t send emails yet, so there is no code to ask for."}</small></span>
      <Switch id="event-code" disabled={!canSendEmail && !form.requireEmailCode && !start.requireEmailCode} checked={form.requireEmailCode} onCheckedChange={requireEmailCode => set({ requireEmailCode })} /></label>
  </FormDrawer>;
}

function Questions({ questions }: { questions: QuestionRecord[] }) {
  const router = useRouter();
  const [rows, setRows] = useState(questions), [editing, setEditing] = useState<QuestionRecord | "new">(), [removing, setRemoving] = useState<QuestionRecord>(), [error, setError] = useState("");
  useEffect(() => setRows(questions), [questions]);
  async function move(index: number, by: number) {
    const next = [...rows];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    setRows(next); setError("");
    try { await send("/api/questions/reorder", "PUT", { questionIds: next.map(row => row.id) }); router.refresh(); }
    catch (failure) { setRows(rows); setError(words(failure)); }
  }
  return <section data-panel="" data-below="" aria-labelledby="questions-title">
    <PanelHeading id="questions-title" title="Questions for guests" description="Every event type asks for name and email, and these.">
      <Button type="button" variant="secondary" disabled={rows.length >= 20} onClick={() => setEditing("new")}><Plus aria-hidden />Add question</Button>
    </PanelHeading>
    {error && <p role="alert" data-panel-error="">{error}</p>}
    {rows.length ? <ul data-panel-list="">{rows.map((question, index) => <li key={question.id}>
      <div data-grow=""><strong>{question.label}</strong><span>{kinds.find(kind => kind.value === question.questionType)!.label}{question.required ? " · must be answered" : ""}</span></div>
      <RowMenu name={question.label} actions={[
        { label: "Edit", onSelect: () => setEditing(question) },
        index > 0 && { label: "Move up", onSelect: () => void move(index, -1) },
        index < rows.length - 1 && { label: "Move down", onSelect: () => void move(index, 1) },
        { label: "Delete question", destructive: true, onSelect: () => setRemoving(question) },
      ]} />
    </li>)}</ul> : <EmptyState icon={<CircleHelp aria-hidden="true" />} title="No questions yet" description="Ask what the meeting is about, so you can prepare." />}
    {editing && <QuestionForm key={editing === "new" ? "new" : editing.id} question={editing === "new" ? undefined : editing} close={() => setEditing(undefined)} />}
    <Confirm open={!!removing} title="Delete this question?" description={`Guests will no longer be asked “${removing?.label}”. Answers you already have are kept.`} action="Delete question"
      onClose={() => setRemoving(undefined)} onConfirm={async () => { await send(`/api/questions/${removing!.id}`, "DELETE"); notify("Question deleted."); router.refresh(); }} />
  </section>;
}

function QuestionForm({ question, close }: { question?: QuestionRecord; close: () => void }) {
  const router = useRouter();
  const start = { label: question?.label ?? "", questionType: question?.questionType ?? "short_text", options: (question?.options ?? []).join("\n"), required: question?.required ?? false };
  const [form, setForm] = useState(start);
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    await send(question ? `/api/questions/${question.id}` : "/api/questions", question ? "PUT" : "POST", {
      label: form.label, questionType: form.questionType, required: form.required,
      options: form.questionType === "single_choice" ? form.options.split("\n").map(option => option.trim()).filter(Boolean) : null,
    });
    close(); notify(question ? "Question saved." : "Question added."); router.refresh();
  });
  return <FormWindow open close={close} title={question ? "Edit question" : "Add a question"} save={save} unsaved={JSON.stringify(form) !== JSON.stringify(start)} action={question ? "Save" : "Add question"} shown={["options"]}>
    <Input id="question-label" label="Question" maxLength={160} required value={form.label} onChange={({ target }) => set({ label: target.value })} />
    <Field id="question-type" label="Kind of answer"><Choice id="question-type" value={form.questionType} options={kinds} onChange={questionType => set({ questionType: questionType as QuestionRecord["questionType"] })} /></Field>
    {form.questionType === "single_choice" && <TextArea id="question-options" label="Choices" hint="One on each line." error={save.errorFor("options")} rows={4} required value={form.options} onChange={({ target }) => set({ options: target.value })} />}
    <Tick checked={form.required} onChange={required => set({ required })}>Guests must answer it</Tick>
  </FormWindow>;
}
