"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { Bell, CircleHelp, Clock, Copy, Gauge, Plus, SlidersHorizontal } from "lucide-react";
import { Input as TextField } from "../../../components/ui/input";
import { formatMinute } from "../../../server/timezone";
import { PageHeading, PanelHeading } from "../app-shell";
import { Confirm } from "../confirm-action";
import { CopyButton } from "../copy-button";
import { FormWindow, SaveWords, useNewer, useSave } from "../form-drawer";
import { LeaveGuard } from "../leave-guard";
import { notify } from "../notices";
import { reminderChoices, span } from "../reminder-words";
import { RowMenu } from "../row-menu";
import { SectionsFrame } from "../sections-frame";
import { send, words } from "../send";
import { SettingRow, SettingRows } from "../setting-row";
import { Button, Choice, EmptyState, Field, Input, Status, TextArea, Tick } from "../ui";
import { ahead, breaks, choices, notices, steps, type Rules, type Weekly } from "./availability";

export type EventSection = "details" | "hours" | "limits" | "questions" | "reminders";
const sections = [
  { id: "details", label: "Details", help: "What guests see when they book.", icon: SlidersHorizontal },
  { id: "hours", label: "Hours", help: "When guests can book this event type.", icon: Clock },
  { id: "limits", label: "Limits", help: "Everything is as usual until you change it here.", icon: Gauge },
  { id: "questions", label: "Questions", help: "Guests are asked for name and email, and these.", icon: CircleHelp },
  { id: "reminders", label: "Reminders", help: "Emails before the meeting. Meetings that are booked already keep theirs.", icon: Bell },
];

export function EventFrame({ id, name, active, link, section, children }: { id: string; name: string; active: boolean; /** Empty while guests can't book it. */ link: string; section: EventSection; children: ReactNode }) {
  const base = `/dashboard/event-type/${id}`;
  return <>
    <PageHeading title={name} status={active ? <Status tone="success">Open</Status> : <Status tone="neutral">Paused</Status>}>{link && <CopyButton value={link} />}</PageHeading>
    <SectionsFrame label="Event type" section={section} groups={[{ items: sections.map(item => ({ ...item, href: item.id === "details" ? base : `${base}/${item.id}` })) }]}>{children}</SectionsFrame>
  </>;
}

type Event = { id: string; savedAt: string };
type Saved = { savedAt: string; questions: QuestionRecord[] };
const patch = (id: string, body: object) => send<Saved>(`/api/event-type/${id}`, "PATCH", body);

const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const usualHours = "usual";

export function EventHours({ id, savedAt, chosen, usual, sets }: Event & { chosen: string | null; usual: Weekly; sets: { id: string; name: string; ranges: Weekly }[] }) {
  const router = useRouter();
  const [value, setValue] = useState(chosen ?? usualHours), [kept, setKept] = useState(value), [at, setAt] = useState(savedAt);
  const unsaved = value !== kept, set = sets.find(own => own.id === value), ranges = set?.ranges ?? usual;
  useNewer([chosen, savedAt], unsaved, () => { setValue(chosen ?? usualHours); setKept(chosen ?? usualHours); setAt(savedAt); });
  const save = useSave(async () => {
    const saved = await patch(id, { savedAt: at, hoursSetId: value === usualHours ? null : value });
    setKept(value); setAt(saved.savedAt); notify("Hours saved."); router.refresh();
  });
  const address = set ? `/dashboard/availability/${set.id}` : "/dashboard/availability";
  return <>
    <LeaveGuard unsaved={unsaved} />
    <SettingRows onSubmit={(event: FormEvent<HTMLFormElement>) => void save.submit(event)} foot={<SaveWords save={save} unsaved={unsaved} action="Save hours" />}>
      <SettingRow id="event-hours" control="field" label="Hours" help={sets.length ? "Closed days and blocked times always count." : <>For other times, first add hours on your <Link data-link="" href="/dashboard/availability">Availability page</Link>.</>}>
        <Choice id="event-hours" className="" value={value} onChange={next => { save.clear(); setValue(next); }} options={[{ value: usualHours, label: "Usual hours" }, ...sets.map(own => ({ value: own.id, label: own.name }))]} />
      </SettingRow>
      <SettingRow id="event-week" control="wide" label={set ? set.name : "Usual hours"} help={<><Link data-link="" href={address}>Change these hours</Link>. That counts for every event type that uses them.</>}>
        <dl data-facts="">{[1, 2, 3, 4, 5, 6, 0].map(weekday => { const day = ranges.filter(range => range.weekday === weekday); return <div key={weekday}>
          <dt>{names[weekday]}</dt><dd>{day.length ? day.map(({ startMinute, endMinute }) => `${formatMinute(startMinute)} – ${endMinute === 1439 ? "midnight" : formatMinute(endMinute)}`).join(", ") : "Closed"}</dd>
        </div>; })}</dl>
      </SettingRow>
    </SettingRows>
  </>;
}

type Limit = "dailyMeetingLimit" | "weeklyMeetingLimit" | "monthlyMeetingLimit";

export function EventLimits({ id, savedAt, saved, usual }: Event & { saved: Partial<Rules>; usual: Rules }) {
  const router = useRouter();
  const [own, setOwn] = useState(saved), [kept, setKept] = useState(saved), [at, setAt] = useState(savedAt);
  // The order in which lines were changed makes no difference.
  const key = (rules: Partial<Rules>) => JSON.stringify(Object.entries(rules).sort(([a], [b]) => a.localeCompare(b)));
  const unsaved = key(own) !== key(kept);
  useNewer([saved, savedAt], unsaved, () => { setOwn(saved); setKept(saved); setAt(savedAt); });
  const set = (rule: keyof Rules, value: number | null | undefined) => { save.clear(); setOwn(({ [rule]: _, ...rest }) => value === undefined ? rest : { ...rest, [rule]: value }); };
  const save = useSave(async () => { const done = await patch(id, { savedAt: at, limits: own }); setKept(own); setAt(done.savedAt); notify("Limits saved."); router.refresh(); });
  const pick = (rule: Exclude<keyof Rules, Limit>, label: string, help: string, list: [number | null, string][], unit: string) => {
    const name = (value: number | null) => choices(list, value, unit).find(option => option.value === String(value))!.label;
    return <SettingRow id={rule} control="field" label={label} help={help}>
      <Choice id={rule} className="" value={rule in own ? String(own[rule]) : "usual"} onChange={value => set(rule, value === "usual" ? undefined : value === "null" ? null : Number(value))}
        options={[{ value: "usual", label: `As usual: ${name(usual[rule])}` }, ...choices(list, own[rule] === undefined ? list[0][0] : own[rule]!, unit)]} />
    </SettingRow>;
  };
  const limit = (rule: Limit, label: string, time: string) => <SettingRow id={rule} control="field" label={label} help={usual[rule] ? `Counts only this event type. Your usual limit of ${usual[rule]} a ${time} counts for all of them together.` : "Counts only this event type. You have no usual limit."}>
    <TextField id={rule} type="number" min={1} max={100} step={1} placeholder="As usual" aria-describedby={`${rule}-help`} value={own[rule] ?? ""} onChange={({ target }) => set(rule, target.value === "" ? undefined : Number(target.value))} />
  </SettingRow>;
  return <>
    <LeaveGuard unsaved={unsaved} />
    <SettingRows onSubmit={(event: FormEvent<HTMLFormElement>) => void save.submit(event)} foot={<SaveWords save={save} unsaved={unsaved} action="Save limits" />}>
      {pick("minimumNoticeHours", "Notice before a meeting", "The latest moment a guest can still book.", notices, "hours")}
      {pick("bookingHorizonDays", "How far ahead", "Guests see free times up to this day.", ahead, "days")}
      {pick("bufferBeforeMinutes", "Break before", "Kept free before each meeting.", breaks, "minutes")}
      {pick("bufferAfterMinutes", "Break after", "Kept free after each meeting.", breaks, "minutes")}
      {pick("startTimeIncrementMinutes", "Time between start times", "How close together the offered times are.", steps, "minutes")}
      {limit("dailyMeetingLimit", "Most meetings a day", "day")}{limit("weeklyMeetingLimit", "Most meetings a week", "week")}{limit("monthlyMeetingLimit", "Most meetings a month", "month")}
    </SettingRows>
  </>;
}

export type QuestionRecord = { id: string; label: string; questionType: "short_text" | "long_text" | "single_choice"; options: string[] | null; required: boolean };
type NewQuestion = Omit<QuestionRecord, "id"> & { id?: string };
const kinds = [{ value: "short_text", label: "Short answer" }, { value: "long_text", label: "Long answer" }, { value: "single_choice", label: "Pick one of a list" }];
const most = 20;

export function EventQuestions({ id, savedAt, saved, others }: Event & { saved: QuestionRecord[]; others: { id: string; name: string; questions: QuestionRecord[] }[] }) {
  const router = useRouter();
  const [rows, setRows] = useState(saved), [at, setAt] = useState(savedAt), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [editing, setEditing] = useState<QuestionRecord | "new">(), [removing, setRemoving] = useState<QuestionRecord>(), [copying, setCopying] = useState(false);
  useNewer([saved, savedAt], false, () => { setRows(saved); setAt(savedAt); });
  const store = async (questions: NewQuestion[]) => { const done = await patch(id, { savedAt: at, questions }); setRows(done.questions); setAt(done.savedAt); setError(""); router.refresh(); };
  async function move(index: number, by: number) {
    if (busy) return;
    const next = [...rows];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    setRows(next); setBusy(true);
    try { await store(next); } catch (failure) { setRows(rows); setError(words(failure)); } finally { setBusy(false); }
  }
  return <section data-panel="" aria-labelledby="questions-title">
    <PanelHeading id="questions-title" title="Questions for guests">
      {others.length > 0 && <Button type="button" variant="secondary" disabled={rows.length >= most} onClick={() => setCopying(true)}><Copy aria-hidden />Copy from…</Button>}
      <Button type="button" variant="secondary" disabled={rows.length >= most} onClick={() => setEditing("new")}><Plus aria-hidden />Add question</Button>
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
    </li>)}</ul> : <EmptyState icon={<CircleHelp aria-hidden="true" />} title="Only name and email" description="Ask what the meeting is about, so you can prepare." />}
    {editing && <QuestionForm key={editing === "new" ? "new" : editing.id} question={editing === "new" ? undefined : editing} close={() => setEditing(undefined)}
      store={question => store(editing === "new" ? [...rows, question] : rows.map(row => row.id === editing.id ? { ...question, id: row.id } : row))} />}
    {copying && <CopyQuestions rows={rows} others={others} close={() => setCopying(false)} store={store} />}
    <Confirm open={!!removing} title="Delete this question?" description={`Guests who book this event type will no longer be asked “${removing?.label}”. Answers you already have are kept.`} action="Delete question"
      onClose={() => setRemoving(undefined)} onConfirm={async () => { await store(rows.filter(row => row.id !== removing!.id)); notify("Question deleted."); }} />
  </section>;
}

function CopyQuestions({ rows, others, store, close }: { rows: QuestionRecord[]; others: { id: string; name: string; questions: QuestionRecord[] }[]; store: (questions: NewQuestion[]) => Promise<void>; close: () => void }) {
  const [from, setFrom] = useState(others[0].id);
  const known = new Set(rows.map(row => row.label.toLowerCase())), all = others.find(other => other.id === from)?.questions ?? [];
  const fresh = all.filter(question => !known.has(question.label.toLowerCase())).slice(0, most - rows.length);
  const save = useSave(async () => {
    if (fresh.length) await store([...rows, ...fresh.map(({ id: _, ...question }) => question)]);
    close(); if (fresh.length) notify(fresh.length === 1 ? "Question copied." : `${fresh.length} questions copied.`);
  });
  return <FormWindow open close={close} title="Copy questions" save={save} unsaved={false} pending="Copying…" action={fresh.length ? `Copy ${fresh.length} ${fresh.length === 1 ? "question" : "questions"}` : "Close"} only={!fresh.length}>
    <Field id="copy-from" label="From"><Choice id="copy-from" value={from} onChange={next => { save.clear(); setFrom(next); }} options={others.map(({ id, name }) => ({ value: id, label: name }))} /></Field>
    {fresh.length ? <ul data-plain-list="">{fresh.map(question => <li key={question.id}>{question.label}</li>)}</ul> : <p data-note="">This event type asks all of them already.</p>}
  </FormWindow>;
}

function QuestionForm({ question, store, close }: { question?: QuestionRecord; store: (question: NewQuestion) => Promise<void>; close: () => void }) {
  const start = { label: question?.label ?? "", questionType: question?.questionType ?? "short_text", options: (question?.options ?? []).join("\n"), required: question?.required ?? false };
  const [form, setForm] = useState(start);
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    await store({
      label: form.label, questionType: form.questionType, required: form.required,
      options: form.questionType === "single_choice" ? form.options.split("\n").map(option => option.trim()).filter(Boolean) : null,
    });
    close(); notify(question ? "Question saved." : "Question added.");
  });
  return <FormWindow open close={close} title={question ? "Edit question" : "Add a question"} save={save} unsaved={JSON.stringify(form) !== JSON.stringify(start)} action={question ? "Save" : "Add question"} shown={["options"]}>
    <Input id="question-label" label="Question" maxLength={160} required value={form.label} onChange={({ target }) => set({ label: target.value })} />
    <Field id="question-type" label="Kind of answer"><Choice id="question-type" value={form.questionType} options={kinds} onChange={questionType => set({ questionType: questionType as QuestionRecord["questionType"] })} /></Field>
    {form.questionType === "single_choice" && <TextArea id="question-options" label="Choices" hint="One on each line." error={save.errorFor("options")} rows={4} required value={form.options} onChange={({ target }) => set({ options: target.value })} />}
    <Tick checked={form.required} onChange={required => set({ required })}>Guests must answer it</Tick>
  </FormWindow>;
}

type Reminder = { minutes: number; host: boolean };
const mostReminders = 3, whoGets = [{ value: "guest", label: "The guest" }, { value: "both", label: "The guest and you" }];

export function EventReminders({ id, savedAt, saved, canSendEmail, hostWants }: Event & { saved: Reminder[]; canSendEmail: boolean; hostWants: boolean }) {
  const router = useRouter();
  const [rows, setRows] = useState(saved), [at, setAt] = useState(savedAt), [editing, setEditing] = useState<Reminder | "new">(), [removing, setRemoving] = useState<Reminder>();
  useNewer([saved, savedAt], false, () => { setRows(saved); setAt(savedAt); });
  const store = async (next: Reminder[]) => { const done = await patch(id, { savedAt: at, reminders: next }); setRows([...next].sort((a, b) => b.minutes - a.minutes)); setAt(done.savedAt); router.refresh(); };
  return <section data-panel="" aria-labelledby="reminders-title">
    <PanelHeading id="reminders-title" title="Reminders">
      <Button type="button" variant="secondary" disabled={rows.length >= mostReminders} onClick={() => setEditing("new")}><Plus aria-hidden />Add reminder</Button>
    </PanelHeading>
    {!canSendEmail && <p data-panel-note="">This app can’t send emails yet, so nobody gets a reminder for now.</p>}
    {canSendEmail && !hostWants && rows.some(({ host }) => host) && <p data-panel-note="">You don’t get yours: you turned reminders off in <Link data-link="" href="/settings/notifications">Settings</Link>.</p>}
    {rows.length ? <ul data-panel-list="">{rows.map(reminder => <li key={reminder.minutes}>
      <div data-grow=""><strong>{span(reminder.minutes)} before</strong><span>To {reminder.host ? "the guest and you" : "the guest"}</span></div>
      <RowMenu name={`${span(reminder.minutes)} before`} actions={[{ label: "Edit", onSelect: () => setEditing(reminder) }, { label: "Delete reminder", destructive: true, onSelect: () => setRemoving(reminder) }]} />
    </li>)}</ul> : <EmptyState icon={<Bell aria-hidden="true" />} title="No reminders" description="Guests get an email when they book and when something changes." />}
    {editing && <ReminderForm key={editing === "new" ? "new" : editing.minutes} reminder={editing === "new" ? undefined : editing} taken={rows.filter(row => row !== editing).map(({ minutes }) => minutes)} close={() => setEditing(undefined)}
      store={reminder => store([...rows.filter(row => row !== editing), reminder])} />}
    <Confirm open={!!removing} title="Delete this reminder?" description="Meetings booked from now on don’t get it. Meetings that are booked already keep it." action="Delete reminder"
      onClose={() => setRemoving(undefined)} onConfirm={async () => { await store(rows.filter(row => row !== removing)); notify("Reminder deleted."); }} />
  </section>;
}

function ReminderForm({ reminder, taken, store, close }: { reminder?: Reminder; taken: number[]; store: (reminder: Reminder) => Promise<void>; close: () => void }) {
  const free = [...new Set([...reminderChoices, ...(reminder ? [reminder.minutes] : [])])].filter(minutes => !taken.includes(minutes)).sort((a, b) => a - b);
  const start = reminder ?? { minutes: [1440, 60, 30].find(minutes => free.includes(minutes)) ?? free[0], host: false };
  const [form, setForm] = useState(start);
  const set = (change: Partial<Reminder>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => { await store(form); close(); notify(reminder ? "Reminder saved." : "Reminder added."); });
  return <FormWindow open close={close} title={reminder ? "Edit reminder" : "Add a reminder"} save={save} unsaved={form.minutes !== start.minutes || form.host !== start.host} action={reminder ? "Save" : "Add reminder"}>
    <Field id="reminder-time" label="When" hint="Whoever books later than this doesn’t get it."><Choice id="reminder-time" value={String(form.minutes)} onChange={value => set({ minutes: Number(value) })} options={free.map(minutes => ({ value: String(minutes), label: `${span(minutes)} before` }))} /></Field>
    <Field id="reminder-who" label="Who gets it"><Choice id="reminder-who" value={form.host ? "both" : "guest"} onChange={value => set({ host: value === "both" })} options={whoGets} /></Field>
  </FormWindow>;
}
