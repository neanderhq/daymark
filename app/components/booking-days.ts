import { addDaysToDateString, getDateInTimezone, getMinuteInTimezone, getWeekdayOfDateString } from "../../server/timezone";

const dayMinutes = 1440;

export function shiftMonth(month: string, delta: number) {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number - 1 + delta, 1)).toISOString().slice(0, 7);
}

const monday = (date: string) => addDaysToDateString(date, -((getWeekdayOfDateString(date) + 6) % 7));

/** Whole weeks from Monday; null is a place without a day. A month that is nearly over goes on with the next weeks. */
export function monthDays(month: string, today: string, ahead: boolean): (string | null)[] {
  const first = `${month}-01`, last = addDaysToDateString(`${shiftMonth(month, 1)}-01`, -1);
  const late = ahead && today.slice(0, 7) === month && addDaysToDateString(today, 14) > last;
  let from = monday(first), until = addDaysToDateString(monday(last), 6);
  if (late) {
    until = addDaysToDateString(monday(today), 20);
    // Never more than six weeks, so weeks that are over make room.
    const earliest = addDaysToDateString(until, -41);
    if (from < earliest) from = earliest;
  }
  const days: (string | null)[] = [];
  for (let day = from; day <= until; day = addDaysToDateString(day, 1)) days.push(day >= first && (day <= last || late) ? day : null);
  return days;
}

/** The seven days that hold this date. They count from today, so no day in them is over. */
export function weekOf(date: string, today: string): string[] {
  const passed = Math.max(0, Math.floor((Date.parse(date) - Date.parse(today)) / (dayMinutes * 60_000 * 7)));
  return Array.from({ length: 7 }, (_, index) => addDaysToDateString(today, passed * 7 + index));
}

export type WeekStart = { start: string; minute: number; /** Until the next start, so every start has its own place to press. */ height: number; side?: "left" | "right" };
export type WeekDay = { date: string; starts: WeekStart[]; /** When a meeting could take place. Everything else is hatched. */ open: { from: number; to: number }[] };

/** Where the free times of these days stand on the wall clock. It adds no time of its own. */
export function weekPlan(dates: string[], free: Record<string, string[]>, timezone: string, durationMinutes: number): WeekDay[] {
  const open: Record<string, { from: number; to: number }[]> = Object.fromEntries(dates.map(date => [date, []]));
  const add = (date: string, from: number, to: number) => { if (open[date] && to > from) open[date].push({ from, to }); };
  // A meeting that began the evening before still fills the morning.
  const plan = [addDaysToDateString(dates[0], -1), ...dates].map(date => {
    const starts = (free[date] ?? []).map(start => ({ start, minute: getMinuteInTimezone(new Date(start), timezone) }));
    for (const { start, minute } of starts) {
      const end = new Date(Date.parse(start) + durationMinutes * 60_000), until = getMinuteInTimezone(end, timezone);
      if (getDateInTimezone(end, timezone) !== date) { add(date, minute, dayMinutes); add(addDaysToDateString(date, 1), 0, until); }
      // While the clocks go back a meeting can end before it began on the wall clock.
      else add(date, minute, until > minute ? until : minute + durationMinutes);
    }
    const minutes = [...new Set(starts.map(({ minute }) => minute))].sort((a, b) => a - b);
    return { date, starts: starts.map(({ start, minute }, index): WeekStart => {
      const next = minutes[minutes.indexOf(minute) + 1] ?? dayMinutes;
      const twin = starts.findIndex((other, at) => at !== index && other.minute === minute);
      return { start, minute, height: Math.min(next - minute, durationMinutes, dayMinutes - minute), ...(twin < 0 ? {} : { side: index < twin ? "left" : "right" }) };
    }) };
  });
  return plan.slice(1).map(({ date, starts }) => {
    const merged: { from: number; to: number }[] = [];
    for (const part of open[date].sort((a, b) => a.from - b.from)) {
      const last = merged.at(-1);
      if (last && part.from <= last.to) last.to = Math.max(last.to, part.to); else merged.push({ ...part });
    }
    return { date, starts, open: merged };
  });
}
