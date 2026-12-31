import type { BusyInterval } from "./google-calendar";
import { and, eq, gt, gte, inArray, lt, ne } from "drizzle-orm";

import { getDb } from "./db";
import { type AvailabilityRules, defaultAvailabilityRules } from "./scheduling";
import { availabilityOverride, availabilityRange, availabilityRule, blockedTime, booking, eventType, hoursSet } from "./schema";
import {
  addDaysToDateString,
  createZonedWallCalendar,
  getDateInTimezone,
  getWeekdayOfDateString,
  isIanaTimezone,
} from "./timezone";

function isValidDateString(date: string): boolean {
  try {
    return addDaysToDateString(date, 0) === date;
  } catch {
    return false;
  }
}

function validRuleValue(value: number | undefined, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : null;
}

export function normalizeAvailabilityRules(
  row: {
    bufferBeforeMinutes: number;
    bufferAfterMinutes: number;
    minimumNoticeHours: number;
    bookingHorizonDays: number;
    startTimeIncrementMinutes: number | null;
    dailyMeetingLimit: number | null;
    weeklyMeetingLimit: number | null;
    monthlyMeetingLimit: number | null;
  } | null,
): AvailabilityRules {
  const validLimit = (value: number | null | undefined) =>
    value !== null && value !== undefined && Number.isInteger(value) && value >= 1 && value <= 100 ? value : null;
  const horizon = validRuleValue(row?.bookingHorizonDays, 365);
  const increment = row?.startTimeIncrementMinutes;
  return {
    bufferBeforeMinutes: validRuleValue(row?.bufferBeforeMinutes, 120) ?? defaultAvailabilityRules.bufferBeforeMinutes,
    bufferAfterMinutes: validRuleValue(row?.bufferAfterMinutes, 120) ?? defaultAvailabilityRules.bufferAfterMinutes,
    minimumNoticeHours: validRuleValue(row?.minimumNoticeHours, 720) ?? defaultAvailabilityRules.minimumNoticeHours,
    bookingHorizonDays: horizon !== null && horizon >= 1
      ? horizon
      : defaultAvailabilityRules.bookingHorizonDays,
    startTimeIncrementMinutes: typeof increment === "number" && [5, 10, 15, 20, 30, 45, 60].includes(increment)
      ? increment
      : defaultAvailabilityRules.startTimeIncrementMinutes,
    dailyMeetingLimit: validLimit(row?.dailyMeetingLimit),
    weeklyMeetingLimit: validLimit(row?.weeklyMeetingLimit),
    monthlyMeetingLimit: validLimit(row?.monthlyMeetingLimit),
  };
}

type SlotExecutor = Pick<ReturnType<typeof getDb>, "select">;

const ruleFields = {
  bufferBeforeMinutes: availabilityRule.bufferBeforeMinutes,
  bufferAfterMinutes: availabilityRule.bufferAfterMinutes,
  minimumNoticeHours: availabilityRule.minimumNoticeHours,
  bookingHorizonDays: availabilityRule.bookingHorizonDays,
  startTimeIncrementMinutes: availabilityRule.startTimeIncrementMinutes,
  dailyMeetingLimit: availabilityRule.dailyMeetingLimit,
  weeklyMeetingLimit: availabilityRule.weeklyMeetingLimit,
  monthlyMeetingLimit: availabilityRule.monthlyMeetingLimit,
};

export async function getAvailabilityRules(
  userId: string,
  executor: SlotExecutor = getDb(),
): Promise<AvailabilityRules> {
  const [row] = await executor.select(ruleFields).from(availabilityRule).where(eq(availabilityRule.userId, userId)).limit(1);
  return normalizeAvailabilityRules(row ?? null);
}

type OwnRules = Partial<AvailabilityRules> | null | undefined;

/** The usual rules with what an event type has of its own. Limits on the number of meetings stay the usual ones, which count for all together. */
export function rulesWith(usual: AvailabilityRules, own: OwnRules): AvailabilityRules {
  if (!own || !Object.keys(own).length) return usual;
  const { dailyMeetingLimit, weeklyMeetingLimit, monthlyMeetingLimit } = usual;
  return normalizeAvailabilityRules({ ...usual, ...own, dailyMeetingLimit, weeklyMeetingLimit, monthlyMeetingLimit });
}

/** The rules and hours for one event type. Without one, such as for a poll or fixed times, everything is as usual. */
export async function getSchedule(hostId: string, eventTypeId?: string | null, executor: SlotExecutor = getDb()) {
  if (!eventTypeId) {
    const usual = await getAvailabilityRules(hostId, executor);
    return { usual, rules: usual, own: null, hours: null };
  }
  const own = { limits: eventType.limits, ranges: hoursSet.ranges, days: hoursSet.days };
  const [row] = await executor.select({ ...ruleFields, ...own }).from(availabilityRule).leftJoin(eventType, eq(eventType.id, eventTypeId))
    .leftJoin(hoursSet, eq(hoursSet.id, eventType.hoursSetId)).where(eq(availabilityRule.userId, hostId)).limit(1);
  // An account from before the usual rules were saved may still have an event type with its own.
  const [event] = row ? [row] : await executor.select(own).from(eventType).leftJoin(hoursSet, eq(hoursSet.id, eventType.hoursSetId)).where(eq(eventType.id, eventTypeId)).limit(1);
  const usual = normalizeAvailabilityRules(row ?? null), limits = event?.limits ?? null;
  return { usual, rules: rulesWith(usual, limits), own: limits, hours: event?.ranges ? { ranges: event.ranges, days: event.days ?? [] } : null };
}

// The longest breaks that an event type can have. A meeting this close may still be in the way.
const longestBreakMs = 120 * 60_000;

/** Booked meetings near a time, each with the breaks of its own event type. */
export async function takenTimes(hostId: string, from: Date, until: Date, usual: AvailabilityRules, executor: SlotExecutor = getDb()) {
  const rows = await executor
    .select({ id: booking.id, startUtc: booking.startUtc, endUtc: booking.endUtc, pollId: booking.pollId, limits: eventType.limits })
    .from(booking)
    .leftJoin(eventType, eq(eventType.id, booking.eventTypeId))
    .where(
      and(
        eq(booking.hostId, hostId),
        eq(booking.status, "active"),
        lt(booking.startUtc, new Date(until.getTime() + longestBreakMs)),
        gt(booking.endUtc, new Date(from.getTime() - longestBreakMs)),
      ),
    );
  return rows.map(({ id, startUtc, endUtc, pollId, limits }) => ({ id, pollId, startUtc, ...bufferedInterval(startUtc, endUtc, rulesWith(usual, pollId ? null : limits)) }));
}

export function bufferedInterval(start: Date, end: Date, rules: AvailabilityRules): { start: Date; end: Date } {
  return {
    start: new Date(start.getTime() - rules.bufferBeforeMinutes * 60_000),
    end: new Date(end.getTime() + rules.bufferAfterMinutes * 60_000),
  };
}

export function intervalsOverlap(left: { start: Date; end: Date }, right: { start: Date; end: Date }): boolean {
  return left.start.getTime() < right.end.getTime() && left.end.getTime() > right.start.getTime();
}

function blockedUtcIntervals(blocked: { date: string; startMinute: number; endMinute: number }[], calendar: ReturnType<typeof createZonedWallCalendar>) {
  const sorted = [...blocked].sort((left, right) => left.date.localeCompare(right.date) || left.startMinute - right.startMinute);
  const merged: typeof blocked = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous?.date === interval.date && interval.startMinute <= previous.endMinute) {
      previous.endMinute = Math.max(previous.endMinute, interval.endMinute);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged.flatMap(({ date, startMinute, endMinute }) => calendar.intervals(date, startMinute, endMinute));
}

function continuousUtcCoverage(intervals: { start: Date; end: Date }[]) {
  const merged: typeof intervals = [];
  for (const interval of intervals.sort((left, right) => +left.start - +right.start)) {
    const previous = merged.at(-1);
    if (!previous || interval.start > previous.end) merged.push({ ...interval });
    else if (interval.end > previous.end) previous.end = interval.end;
  }
  return merged;
}

type SlotQuery = {
  hostId: string;
  /** Left out for a meeting that belongs to no event type. */
  eventTypeId?: string | null;
  hostTimezone: string;
  durationMinutes: number;
  timezone: string;
  executor?: SlotExecutor;
  excludeBookingId?: string;
  applySchedulingLimits?: boolean;
  busyTimes?: BusyInterval[];
  hostCalendar?: ReturnType<typeof createZonedWallCalendar>;
};

type LoadBusyTimes = (starts: Date[]) => Promise<BusyInterval[]>;

export function getAvailableSlots({ date, ...query }: SlotQuery & { date: string }): Promise<Date[]> {
  return getAvailableSlotsForDates({ ...query, dates: [date] });
}

export async function getAvailableSlotsForDates(
  query: SlotQuery & { dates: string[]; loadBusyTimes?: LoadBusyTimes },
): Promise<Date[]> {
  if (
    typeof query.hostId !== "string" ||
    query.hostId.trim().length === 0 ||
    !isIanaTimezone(query.hostTimezone) ||
    !isIanaTimezone(query.timezone) ||
    !Number.isInteger(query.durationMinutes) ||
    query.durationMinutes <= 0
  ) {
    return [];
  }

  const now = new Date();
  const today = getDateInTimezone(now, query.timezone);
  const upcomingDates = query.dates.filter(date => typeof date === "string" && isValidDateString(date) && date >= today);
  if (!upcomingDates.length) return [];

  const schedule = await getSchedule(query.hostId, query.eventTypeId, query.executor), { rules, hours } = schedule;
  const applySchedulingLimits = query.applySchedulingLimits !== false;
  const lastDate = addDaysToDateString(today, rules.bookingHorizonDays - 1);
  const eligibleDates = new Set(applySchedulingLimits ? upcomingDates.filter(date => date <= lastDate) : upcomingDates);
  if (!eligibleDates.size) return [];

  const database = query.executor ?? getDb();
  // Host and invitee calendar dates can differ by up to two days in extreme IANA zones.
  const hostDates = [...new Set([...eligibleDates].flatMap(date =>
    [-2, -1, 0, 1, 2].map(adjustment => addDaysToDateString(date, adjustment)),
  ))].filter(isValidDateString);

  const [weeklyRanges, overrides, blockedTimes] = await Promise.all([
    hours ? hours.ranges : database
      .select({
        weekday: availabilityRange.weekday,
        startMinute: availabilityRange.startMinute,
        endMinute: availabilityRange.endMinute,
      })
      .from(availabilityRange)
      .where(eq(availabilityRange.userId, query.hostId)),
    database
      .select({
        date: availabilityOverride.date,
        kind: availabilityOverride.kind,
        startMinute: availabilityOverride.startMinute,
        endMinute: availabilityOverride.endMinute,
      })
      .from(availabilityOverride)
      .where(and(eq(availabilityOverride.userId, query.hostId), inArray(availabilityOverride.date, hostDates))),
    database
      .select({
        date: blockedTime.date,
        startMinute: blockedTime.startMinute,
        endMinute: blockedTime.endMinute,
      })
      .from(blockedTime)
      .where(and(eq(blockedTime.userId, query.hostId), inArray(blockedTime.date, hostDates))),
  ]);

  const overridesByDate = Map.groupBy(overrides, override => override.date);
  const blockedByDate = Map.groupBy(blockedTimes, block => block.date);
  const calendar = query.hostCalendar ?? createZonedWallCalendar(query.hostTimezone);

  const candidates = new Map<number, Date>();
  const durationMs = query.durationMinutes * 60_000;
  for (const hostDate of hostDates) {
    const dateOverrides = overridesByDate.get(hostDate) ?? [];
    let effectiveRanges: { startMinute: number; endMinute: number }[];
    if (dateOverrides.some((override) => override.kind === "unavailable")) {
      effectiveRanges = [];
    } else {
      const overrideRanges: { startMinute: number; endMinute: number }[] = [];
      for (const override of dateOverrides) {
        // A day with other hours belongs to the usual hours. Only a closed day counts for all.
        if (hours || override.kind !== "available" || override.startMinute === null || override.endMinute === null) continue;
        overrideRanges.push({ startMinute: override.startMinute, endMinute: override.endMinute });
      }
      overrideRanges.push(...hours?.days.find(({ date }) => date === hostDate)?.ranges ?? []);
      if (overrideRanges.length > 0) {
        effectiveRanges = overrideRanges;
      } else {
        const weekday = getWeekdayOfDateString(hostDate);
        effectiveRanges = weeklyRanges
          .filter((range) => range.weekday === weekday)
          .map((range) => ({ startMinute: range.startMinute, endMinute: range.endMinute }));
      }
    }

    if (!effectiveRanges.length) continue;
    const blockedIntervals = blockedUtcIntervals(blockedByDate.get(hostDate) ?? [], calendar);
    const ranges = effectiveRanges.map(range => ({ ...range, intervals: calendar.intervals(hostDate, range.startMinute, range.endMinute) }));
    // A repeated hour can move between adjacent wall ranges mid-booking. Keep their original start grids.
    const longEnough = (interval: { start: Date; end: Date }) => +interval.end - +interval.start >= durationMs;
    const foldCoverage = calendar.hasFold(hostDate)
      ? continuousUtcCoverage(ranges.flatMap(range => range.intervals)).filter(longEnough)
      : undefined;
    const checkedFoldMinutes = foldCoverage && new Set<number>();
    for (const range of ranges) {
      const availableIntervals = foldCoverage ?? range.intervals.filter(longEnough);
      if (!availableIntervals.length) continue;
      const increment = applySchedulingLimits
        ? rules.startTimeIncrementMinutes ?? query.durationMinutes
        : query.durationMinutes;
      for (let minute = range.startMinute; minute < range.endMinute; minute += increment) {
        if (checkedFoldMinutes?.has(minute)) continue;
        checkedFoldMinutes?.add(minute);
        const start = calendar.start(hostDate, minute);
        if (!start) continue;
        const end = new Date(start.getTime() + durationMs);
        if (!availableIntervals.some(interval => start >= interval.start && end <= interval.end) ||
          !eligibleDates.has(getDateInTimezone(start, query.timezone)) ||
          blockedIntervals.some(blocked => intervalsOverlap({ start, end }, blocked))) continue;
        candidates.set(start.getTime(), start);
      }
    }
  }

  const slots = [...candidates.values()];
  return filterAvailableStarts({
    hostId: query.hostId,
    durationMinutes: query.durationMinutes,
    starts: slots,
    executor: query.executor,
    excludeBookingId: query.excludeBookingId,
    schedule,
    eventTypeId: query.eventTypeId,
    hostTimezone: query.hostTimezone,
    applySchedulingLimits,
    busyTimes: query.busyTimes,
    loadBusyTimes: query.loadBusyTimes,
    now,
  });
}

export async function getAvailableProposedStarts(query: {
  hostId: string;
  hostTimezone: string;
  durationMinutes: number;
  starts: Date[];
  executor?: SlotExecutor;
  busyTimes?: BusyInterval[];
  loadBusyTimes?: LoadBusyTimes;
  hostCalendar?: ReturnType<typeof createZonedWallCalendar>;
}): Promise<Date[]> {
  if (
    typeof query.hostId !== "string" ||
    query.hostId.trim().length === 0 ||
    !isIanaTimezone(query.hostTimezone) ||
    !Number.isInteger(query.durationMinutes) ||
    query.durationMinutes <= 0 ||
    !Array.isArray(query.starts)
  ) {
    return [];
  }

  const starts = [...new Map(
    query.starts
      .filter((start) => start instanceof Date && Number.isFinite(start.getTime()))
      .map((start) => [start.getTime(), start]),
  ).values()];
  if (starts.length === 0) return [];

  const database = query.executor ?? getDb();
  const hostDates = [...new Set(starts.flatMap((start) => {
    const end = new Date(start.getTime() + query.durationMinutes * 60_000);
    return [getDateInTimezone(start, query.hostTimezone), getDateInTimezone(new Date(end.getTime() - 1), query.hostTimezone)];
  }))];
  const [overrides, blockedTimes] = await Promise.all([
    database
      .select({ date: availabilityOverride.date, kind: availabilityOverride.kind })
      .from(availabilityOverride)
      .where(and(eq(availabilityOverride.userId, query.hostId), inArray(availabilityOverride.date, hostDates))),
    database
      .select({ date: blockedTime.date, startMinute: blockedTime.startMinute, endMinute: blockedTime.endMinute })
      .from(blockedTime)
      .where(and(eq(blockedTime.userId, query.hostId), inArray(blockedTime.date, hostDates))),
  ]);
  const unavailableDates = new Set(overrides.filter((override) => override.kind === "unavailable").map((override) => override.date));
  const blockedIntervals = blockedUtcIntervals(blockedTimes, query.hostCalendar ?? createZonedWallCalendar(query.hostTimezone));
  const schedule = await getSchedule(query.hostId, null, query.executor);
  const unblocked = starts.filter((start) => {
    const end = new Date(start.getTime() + query.durationMinutes * 60_000);
    const firstDate = getDateInTimezone(start, query.hostTimezone);
    const lastDate = getDateInTimezone(new Date(end.getTime() - 1), query.hostTimezone);
    if (unavailableDates.has(firstDate) || unavailableDates.has(lastDate)) return false;
    return !blockedIntervals.some((blocked) => intervalsOverlap({ start, end }, blocked));
  });
  return filterAvailableStarts({
    hostId: query.hostId,
    durationMinutes: query.durationMinutes,
    starts: unblocked,
    executor: query.executor,
    schedule,
    hostTimezone: query.hostTimezone,
    applySchedulingLimits: false,
    busyTimes: query.busyTimes,
    loadBusyTimes: query.loadBusyTimes,
  });
}

async function filterAvailableStarts(query: {
  hostId: string;
  durationMinutes: number;
  starts: Date[];
  executor?: SlotExecutor;
  excludeBookingId?: string;
  schedule: Awaited<ReturnType<typeof getSchedule>>;
  eventTypeId?: string | null;
  hostTimezone: string;
  applySchedulingLimits?: boolean;
  busyTimes?: BusyInterval[];
  loadBusyTimes?: LoadBusyTimes;
  now?: Date;
}): Promise<Date[]> {
  const now = query.now ?? new Date();
  const { rules, usual } = query.schedule;
  const minimumNoticeMs = rules.minimumNoticeHours * 3_600_000;
  const starts = [...new Map(
    query.starts
      .filter((start) => start.getTime() >= now.getTime() + minimumNoticeMs)
      .map((start) => [start.getTime(), start]),
  ).values()].sort((left, right) => left.getTime() - right.getTime());
  if (starts.length === 0) return [];

  const busyTimes = query.loadBusyTimes ? await query.loadBusyTimes(starts) : query.busyTimes;
  const candidateEnds = starts.map((start) => new Date(start.getTime() + query.durationMinutes * 60_000));
  const { start: windowStart } = bufferedInterval(starts[0], candidateEnds[0], rules);
  const { end: windowEnd } = bufferedInterval(starts[0], candidateEnds[candidateEnds.length - 1], rules);
  const database = query.executor ?? getDb();
  const existingBookings = await takenTimes(query.hostId, windowStart, windowEnd, usual, database);

  const withinMeetingLimits = query.applySchedulingLimits !== false
    ? await getMeetingLimitCheck(query, starts, database)
    : undefined;

  const excludedStart = existingBookings.find(row => row.id === query.excludeBookingId)?.startUtc.getTime();
  const conflicts = continuousUtcCoverage([
    ...(busyTimes ?? []),
    ...existingBookings
      .filter(row => row.id !== query.excludeBookingId)
      .map(({ start, end }) => ({ start, end })),
  ]);
  // Both starts and conflicts are ordered. Each expired conflict is skipped once across the range.
  let conflictIndex = 0;
  return starts.filter((start, index) => {
    if (start.getTime() === excludedStart) return false;
    if (withinMeetingLimits && !withinMeetingLimits(start)) return false;
    const interval = bufferedInterval(start, candidateEnds[index], rules);
    let conflict = conflicts[conflictIndex];
    while (conflict && conflict.end <= interval.start) conflict = conflicts[++conflictIndex];
    return !conflict || !intervalsOverlap(interval, conflict);
  });
}

function weekStartFor(date: string) {
  const weekday = getWeekdayOfDateString(date);
  return addDaysToDateString(date, weekday === 0 ? -6 : 1 - weekday);
}

async function getMeetingLimitCheck(
  query: { hostId: string; hostTimezone: string; excludeBookingId?: string; eventTypeId?: string | null; schedule: { usual: AvailabilityRules; own: OwnRules } },
  starts: Date[],
  database: SlotExecutor,
) {
  // The usual limits count all meetings together, an event type's own ones only its meetings.
  const { usual, own } = query.schedule;
  const limits = [{ from: usual, mine: false }, { from: own ?? {}, mine: true }].flatMap(({ from, mine }) => [
    { limit: from.dailyMeetingLimit, keyFor: (date: string) => date },
    { limit: from.weeklyMeetingLimit, keyFor: weekStartFor },
    { limit: from.monthlyMeetingLimit, keyFor: (date: string) => `${date.slice(0, 7)}-01` },
  ].flatMap(({ limit, keyFor }) => limit ? [{ limit, keyFor, mine, counts: new Map<string, number>() }] : []));
  if (!limits.length) return;

  const localDates = starts.map(start => getDateInTimezone(start, query.hostTimezone));
  const dates = [...new Set(localDates)].sort();
  const first = dates[0];
  const last = dates[dates.length - 1];
  const dayMs = 86_400_000;
  const from = Math.min(...limits.map(({ keyFor }) => Date.parse(keyFor(first))));
  const until = [Date.parse(last) + dayMs];
  if (usual.weeklyMeetingLimit || own?.weeklyMeetingLimit) until.push(Date.parse(weekStartFor(last)) + 7 * dayMs);
  if (usual.monthlyMeetingLimit || own?.monthlyMeetingLimit) {
    const lastMonth = new Date(`${last.slice(0, 7)}-01`);
    until.push(lastMonth.setUTCMonth(lastMonth.getUTCMonth() + 1));
  }
  // Pad the UTC bounds by a day for the host's offset, then count by host-local period.
  const activeStarts = await database
    .select({ startUtc: booking.startUtc, eventTypeId: booking.eventTypeId, pollId: booking.pollId })
    .from(booking)
    .where(and(
      eq(booking.hostId, query.hostId),
      eq(booking.status, "active"),
      gte(booking.startUtc, new Date(from - dayMs)),
      lt(booking.startUtc, new Date(Math.max(...until) + dayMs)),
      ...(query.excludeBookingId ? [ne(booking.id, query.excludeBookingId)] : []),
    ));
  for (const { startUtc, eventTypeId, pollId } of activeStarts) {
    const date = getDateInTimezone(startUtc, query.hostTimezone);
    for (const { keyFor, counts, mine } of limits) {
      if (mine && (pollId || eventTypeId !== query.eventTypeId)) continue;
      const key = keyFor(date);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return (start: Date) => {
    const date = getDateInTimezone(start, query.hostTimezone);
    return limits.every(({ keyFor, counts, limit }) => (counts.get(keyFor(date)) ?? 0) < limit);
  };
}
