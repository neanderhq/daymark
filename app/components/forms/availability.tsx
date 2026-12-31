"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CalendarOff, CalendarRange, Plus, X } from "lucide-react";
import { Button as IconButton } from "../../../components/ui/button";
import { Input as TextField } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { addDaysToDateString, formatDay, formatMinute, getDateInTimezone } from "../../../server/timezone";
import { PanelHeading } from "../app-shell";
import { Confirm } from "../confirm-action";
import { DatePicker } from "../date-picker";
import { FormWindow, useSave } from "../form-drawer";
import { LeaveGuard } from "../leave-guard";
import { notify } from "../notices";
import { RowMenu } from "../row-menu";
import { send, SendError } from "../send";
import { SettingRow, SettingRows } from "../setting-row";
import { Tip } from "../tip";
import { Button, Choice, EmptyState, Field, Input, Tick, TimeChoice, type Option } from "../ui";

type Range = { startMinute: number; endMinute: number };
const week = [1, 2, 3, 4, 5, 6, 0];
const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ended = (minute: number) => minute === 1439 ? "midnight" : formatMinute(minute);
const spoken = ({ startMinute, endMinute }: Range) => `${formatMinute(startMinute)} – ${ended(endMinute)}`;

/** The times of one day. Another one starts an hour after the last. */
function Ranges({ day, ranges, onChange, single }: { day: string; ranges: Range[]; onChange: (ranges: Range[]) => void; single?: boolean }) {
  const last = ranges.at(-1)!, room = !single && last.endMinute < 1380;
  const set = (index: number, change: Partial<Range>) => onChange(ranges.map((range, at) => at === index ? { ...range, ...change } : range));
  return <div data-ranges="">{ranges.map((range, index) => <div key={index}>
    <TimeChoice label={`${day}, start${index ? ` ${index + 1}` : ""}`} value={range.startMinute} onChange={startMinute => set(index, { startMinute })} />
    <span aria-hidden>–</span>
    <TimeChoice end label={`${day}, end${index ? ` ${index + 1}` : ""}`} value={range.endMinute} onChange={endMinute => set(index, { endMinute })} />
    {ranges.length > 1 && <Tip label="Remove these hours"><IconButton type="button" variant="ghost" size="icon" aria-label={`Remove ${spoken(range)} on ${day}`} onClick={() => onChange(ranges.filter((_, at) => at !== index))}><X aria-hidden /></IconButton></Tip>}
    {index === ranges.length - 1 && room && <Tip label="Add hours"><IconButton type="button" variant="ghost" size="icon" aria-label={`Add hours on ${day}`}
      onClick={() => { const startMinute = Math.min(last.endMinute + 60, 1380); onChange([...ranges, { startMinute, endMinute: Math.min(startMinute + 60, 1439) }]); }}><Plus aria-hidden /></IconButton></Tip>}
  </div>)}</div>;
}

function checkRanges(day: string, ranges: Range[]) {
  const sorted = [...ranges].sort((a, b) => a.startMinute - b.startMinute);
  for (const [index, range] of sorted.entries()) {
    if (range.endMinute <= range.startMinute) throw new SendError(`${day}: the end must be after the start.`);
    if (index && range.startMinute < sorted[index - 1].endMinute) throw new SendError(`${day}: two of the times overlap.`);
  }
}

const byDay = (saved: (Range & { weekday: number })[]) => names.map((_, weekday) => {
  const ranges = saved.filter(range => range.weekday === weekday).map(({ startMinute, endMinute }) => ({ startMinute, endMinute }));
  return { on: ranges.length > 0, ranges: ranges.length ? ranges : [{ startMinute: 540, endMinute: 1020 }] };
});

/** Shows what was saved elsewhere, once the page hears of it. Changes that are not saved yet stay. */
function useNewer(saved: unknown, unsaved: boolean, take: () => void) {
  const now = JSON.stringify(saved), last = useRef(now);
  useEffect(() => {
    if (last.current === now) return;
    last.current = now;
    if (!unsaved) take();
  });
}

export function WeeklyHours({ saved }: { saved: (Range & { weekday: number })[] }) {
  const router = useRouter();
  const [days, setDays] = useState(() => byDay(saved));
  const [kept, setKept] = useState(() => JSON.stringify(days));
  const unsaved = JSON.stringify(days) !== kept;
  useNewer(saved, unsaved, () => { const next = byDay(saved); setDays(next); setKept(JSON.stringify(next)); });
  const set = (weekday: number, change: Partial<typeof days[number]>) => { save.clear(); setDays(now => now.map((day, at) => at === weekday ? { ...day, ...change } : day)); };
  const save = useSave(async () => {
    const open = (all: typeof days) => all.flatMap((day, weekday) => day.on ? day.ranges.map(range => ({ weekday, ...range })) : []);
    const ranges = open(days);
    if (!ranges.length) throw new SendError("Turn on at least one day. To stop bookings, pause your event types instead.");
    days.forEach((day, weekday) => { if (day.on) checkRanges(names[weekday], day.ranges); });
    await send("/api/availability", "PUT", { ranges, before: open(JSON.parse(kept)) });
    setKept(JSON.stringify(days)); notify("Weekly hours saved."); router.refresh();
  });
  return <form data-panel="" aria-labelledby="week-title" onSubmit={save.submit}>
    <LeaveGuard unsaved={unsaved} />
    <PanelHeading id="week-title" title="Weekly hours" description="Guests can book inside these hours." />
    <ul data-panel-list="" data-week="">{week.map(weekday => { const day = days[weekday]; return <li key={weekday}>
      <label htmlFor={`day-${weekday}`}><Switch id={`day-${weekday}`} checked={day.on} onCheckedChange={on => set(weekday, { on })} />{names[weekday]}</label>
      {day.on ? <Ranges day={names[weekday]} ranges={day.ranges} onChange={ranges => set(weekday, { ranges })} /> : <span>Closed</span>}
    </li>; })}</ul>
    <Foot save={save} unsaved={unsaved} action="Save hours" />
  </form>;
}

function Foot({ save, unsaved, action }: { save: ReturnType<typeof useSave>; unsaved: boolean; action: string }) {
  return <div data-setting-foot="">
    {save.problem ? <p role="alert">{save.problem.text}</p> : unsaved && <p>You have changes that are not saved.</p>}
    <Button type="submit" disabled={save.saving || !unsaved}>{save.saving ? "Saving…" : action}</Button>
  </div>;
}

export type Special = { date: string; ranges: Range[] };

export function SpecialDays({ days, timezone }: { days: Special[]; timezone: string }) {
  const router = useRouter();
  const [editing, setEditing] = useState<Special | "new">(), [removing, setRemoving] = useState<Special>(), [all, setAll] = useState(false);
  return <section data-panel="" aria-labelledby="days-title">
    <PanelHeading id="days-title" title="Days with other hours" description="Holidays, or a day that starts later.">
      <Button type="button" variant="secondary" onClick={() => setEditing("new")}><Plus aria-hidden />Add day</Button>
    </PanelHeading>
    {days.length ? <ul data-panel-list="">{(all ? days : days.slice(0, 5)).map(day => <li key={day.date}>
      <div data-grow=""><strong>{formatDay(day.date)}</strong><span>{day.ranges.length ? day.ranges.map(spoken).join(", ") : "Closed all day"}</span></div>
      <RowMenu name={formatDay(day.date)} actions={[{ label: "Edit", onSelect: () => setEditing(day) }, { label: "Use weekly hours again", destructive: true, onSelect: () => setRemoving(day) }]} />
    </li>)}</ul> : <EmptyState icon={<CalendarRange aria-hidden="true" />} title="No such days" description="Every week uses your weekly hours." />}
    <More shown={all} count={days.length} onPress={() => setAll(true)} />
    {editing && <SpecialForm day={editing === "new" ? undefined : editing} taken={days.map(day => day.date)} timezone={timezone} close={() => setEditing(undefined)} />}
    <Confirm open={!!removing} title="Use weekly hours again?" description={`${removing ? formatDay(removing.date) : "This day"} goes back to your weekly hours.`} action="Use weekly hours" onClose={() => setRemoving(undefined)}
      onConfirm={async () => { await send("/api/availability/overrides", "DELETE", { date: removing!.date }); notify("Weekly hours apply again."); router.refresh(); }} />
  </section>;
}

const More = ({ shown, count, onPress }: { shown: boolean; count: number; onPress: () => void }) => !shown && count > 5 ? <p data-panel-foot=""><button type="button" data-link="" onClick={onPress}>Show all {count}</button></p> : null;

function SpecialForm({ day, taken, timezone, close }: { day?: Special; taken: string[]; timezone: string; close: () => void }) {
  const router = useRouter(), today = getDateInTimezone(new Date(), timezone);
  const [start] = useState(() => {
    let date = day?.date ?? addDaysToDateString(today, 1);
    while (!day && taken.includes(date)) date = addDaysToDateString(date, 1);
    return { date, closed: day ? !day.ranges.length : true, ranges: day?.ranges.length ? day.ranges : [{ startMinute: 540, endMinute: 1020 }] };
  });
  const [form, setForm] = useState(start);
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    if (!day && taken.includes(form.date)) throw new SendError("This day already has other hours. Edit it in the list.");
    if (!form.closed) checkRanges("This day", form.ranges);
    await send("/api/availability/overrides", "PUT", { date: form.date, unavailable: form.closed, ranges: form.closed ? [] : form.ranges });
    close(); notify("Day saved."); router.refresh();
  });
  return <FormWindow open close={close} title={day ? `Hours on ${formatDay(day.date)}` : "Add a day with other hours"} save={save} unsaved={JSON.stringify(form) !== JSON.stringify(start)} action="Save">
    {!day && <Field id="special-day" label="Day"><div><DatePicker label="Day" value={form.date} min={today} format={formatDay} onChange={date => set({ date })} /></div></Field>}
    <Tick checked={form.closed} onChange={closed => set({ closed })}>Closed all day</Tick>
    {!form.closed && <Ranges day="This day" ranges={form.ranges} onChange={ranges => set({ ranges })} />}
  </FormWindow>;
}

export type Block = Range & { id: string; date: string; note: string | null };

export function BlockedTimes({ blocks, timezone }: { blocks: Block[]; timezone: string }) {
  const router = useRouter();
  const [adding, setAdding] = useState(false), [removing, setRemoving] = useState<Block>(), [all, setAll] = useState(false);
  return <section data-panel="" aria-labelledby="blocks-title">
    <PanelHeading id="blocks-title" title="Blocked times" description="A part of one day when nobody can book.">
      <Button type="button" variant="secondary" onClick={() => setAdding(true)}><Plus aria-hidden />Block time</Button>
    </PanelHeading>
    {blocks.length ? <ul data-panel-list="">{(all ? blocks : blocks.slice(0, 5)).map(block => <li key={block.id}>
      <div data-grow=""><strong>{formatDay(block.date)}</strong><span>{spoken(block)}{block.note && ` · ${block.note}`}</span></div>
      <Tip label="Remove"><IconButton type="button" variant="ghost" size="icon" aria-label={`Open ${spoken(block)} on ${formatDay(block.date)} for booking again`} onClick={() => setRemoving(block)}><X aria-hidden /></IconButton></Tip>
    </li>)}</ul> : <EmptyState icon={<CalendarOff aria-hidden="true" />} title="Nothing blocked" description="Block a time for an appointment or a long lunch." />}
    <More shown={all} count={blocks.length} onPress={() => setAll(true)} />
    {adding && <BlockForm timezone={timezone} close={() => setAdding(false)} />}
    <Confirm open={!!removing} title="Remove this blocked time?" description="Guests can book this time again." action="Remove" onClose={() => setRemoving(undefined)}
      onConfirm={async () => { await send(`/api/availability/blocks/${removing!.id}`, "DELETE"); notify("Guests can book this time again."); router.refresh(); }} />
  </section>;
}

function BlockForm({ timezone, close }: { timezone: string; close: () => void }) {
  const router = useRouter(), today = getDateInTimezone(new Date(), timezone);
  const [start] = useState(() => ({ date: addDaysToDateString(today, 1), startMinute: 720, endMinute: 780, note: "" }));
  const [form, setForm] = useState(start);
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    checkRanges("Blocked time", [form]);
    await send("/api/availability/blocks", "POST", form);
    close(); notify("Time blocked."); router.refresh();
  });
  return <FormWindow open close={close} title="Block time" save={save} unsaved={JSON.stringify(form) !== JSON.stringify(start)} action="Block time">
    <Field id="block-day" label="Day"><div><DatePicker label="Day" value={form.date} min={today} format={formatDay} onChange={date => set({ date })} /></div></Field>
    <Ranges single day="Blocked time" ranges={[form]} onChange={ranges => set(ranges[0])} />
    <Input id="block-note" label="Note" optional maxLength={200} hint="Only you see it." value={form.note} onChange={({ target }) => set({ note: target.value })} />
  </FormWindow>;
}

type Rules = { bufferBeforeMinutes: number; bufferAfterMinutes: number; minimumNoticeHours: number; bookingHorizonDays: number; startTimeIncrementMinutes: number | null; dailyMeetingLimit: number | null; weeklyMeetingLimit: number | null; monthlyMeetingLimit: number | null };
const breaks: [number, string][] = [[0, "No break"], ...[5, 10, 15, 30, 45, 60, 90, 120].map(minutes => [minutes, `${minutes} minutes`] as [number, string])];
const notices: [number, string][] = [[0, "Any time"], [1, "1 hour"], [2, "2 hours"], [4, "4 hours"], [12, "12 hours"], [24, "1 day"], [48, "2 days"], [72, "3 days"], [168, "1 week"]];
const ahead: [number, string][] = [[7, "1 week"], [14, "2 weeks"], [30, "30 days"], [60, "60 days"], [90, "90 days"], [180, "180 days"], [365, "1 year"]];
const steps: [number | null, string][] = [[null, "Length of the meeting"], ...[5, 10, 15, 20, 30, 45, 60].map(minutes => [minutes, `${minutes} minutes`] as [number, string])];
/** The usual choices, and the saved value when it is another one. */
const choices = (list: [number | null, string][], value: number | null, unit: string): Option[] =>
  (list.some(([known]) => known === value) ? list : [...list, [value, `${value} ${unit}`] as [number | null, string]]).map(([known, label]) => ({ value: String(known), label }));

export function BookingRules({ saved }: { saved: Rules }) {
  const router = useRouter();
  const [rules, setRules] = useState(saved), [kept, setKept] = useState(() => JSON.stringify(saved));
  const unsaved = JSON.stringify(rules) !== kept;
  useNewer(saved, unsaved, () => { setRules(saved); setKept(JSON.stringify(saved)); });
  const set = (change: Partial<Rules>) => { save.clear(); setRules(now => ({ ...now, ...change })); };
  const save = useSave(async () => { await send("/api/availability/rules", "PUT", { ...rules, before: JSON.parse(kept) }); setKept(JSON.stringify(rules)); notify("Booking rules saved."); router.refresh(); });
  const pick = (key: keyof Rules, label: string, help: string, list: [number | null, string][], unit: string) => <SettingRow id={key} control="field" label={label} help={help}>
    <Choice id={key} className="" value={String(rules[key])} options={choices(list, rules[key], unit)} onChange={value => set({ [key]: value === "null" ? null : Number(value) })} />
  </SettingRow>;
  const limit = (key: "dailyMeetingLimit" | "weeklyMeetingLimit" | "monthlyMeetingLimit", label: string) => <SettingRow id={key} control="field" label={label} help="Leave empty for no limit.">
    <TextField id={key} type="number" min={1} max={100} step={1} placeholder="No limit" aria-describedby={`${key}-help`} value={rules[key] ?? ""} onChange={({ target }) => set({ [key]: target.value === "" ? null : Number(target.value) })} />
  </SettingRow>;
  return <section data-panel="" aria-labelledby="rules-title">
    <LeaveGuard unsaved={unsaved} />
    <PanelHeading id="rules-title" title="Booking rules" description="They apply to every event type." />
    <SettingRows inset onSubmit={(event: FormEvent<HTMLFormElement>) => void save.submit(event)} foot={<>
      {save.problem ? <p role="alert">{save.problem.text}</p> : unsaved && <p>You have changes that are not saved.</p>}
      <Button type="submit" disabled={save.saving || !unsaved}>{save.saving ? "Saving…" : "Save rules"}</Button>
    </>}>
      {pick("minimumNoticeHours", "Notice before a meeting", "The latest moment a guest can still book.", notices, "hours")}
      {pick("bookingHorizonDays", "How far ahead", "Guests see free times up to this day.", ahead, "days")}
      {pick("bufferBeforeMinutes", "Break before", "Kept free before each meeting.", breaks, "minutes")}
      {pick("bufferAfterMinutes", "Break after", "Kept free after each meeting.", breaks, "minutes")}
      {pick("startTimeIncrementMinutes", "Time between start times", "How close together the offered times are.", steps, "minutes")}
      {limit("dailyMeetingLimit", "Most meetings a day")}{limit("weeklyMeetingLimit", "Most meetings a week")}{limit("monthlyMeetingLimit", "Most meetings a month")}
    </SettingRows>
  </section>;
}
