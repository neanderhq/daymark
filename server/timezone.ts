const ianaTimezones = new Set(Intl.supportedValuesOf("timeZone"));
const zoneFormatters = new Map<string, { formatter: Intl.DateTimeFormat; isIana: boolean }>();
const maxZoneFormatters = 64;

function zoneFormatter(timezone: string) {
  const cached = zoneFormatters.get(timezone);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const canonical = formatter.resolvedOptions().timeZone;
  const entry = { formatter, isIana: canonical === "UTC" || ianaTimezones.has(canonical) };
  // Month availability formats thousands of instants. Bound the cache because
  // requests can supply time zone aliases and spelling variants.
  if (zoneFormatters.size >= maxZoneFormatters) {
    const oldest = zoneFormatters.keys().next();
    if (!oldest.done) zoneFormatters.delete(oldest.value);
  }
  zoneFormatters.set(timezone, entry);
  return entry;
}

export function isIanaTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 100) return false;
  try {
    return zoneFormatter(value).isIana;
  } catch {
    return false;
  }
}

type ZonedWallTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
};

function readZonedWallTime(instant: Date, timezone: string): ZonedWallTime {
  const parts = zoneFormatter(timezone).formatter.formatToParts(instant);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
}

function getTimezoneOffsetMs(instant: Date, timezone: string): number {
  const wallTime = readZonedWallTime(instant, timezone);
  return (
    Date.UTC(wallTime.year, wallTime.month - 1, wallTime.day, wallTime.hour, wallTime.minute) -
    Date.UTC(
      instant.getUTCFullYear(),
      instant.getUTCMonth(),
      instant.getUTCDate(),
      instant.getUTCHours(),
      instant.getUTCMinutes(),
      instant.getUTCSeconds(),
      instant.getUTCMilliseconds(),
    )
  );
}

function parseDateString(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new TypeError("Expected a YYYY-MM-DD date.");

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timestamp = Date.UTC(year, month - 1, day);
  const parsed = new Date(timestamp);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new TypeError("Expected a valid YYYY-MM-DD date.");
  }
  return timestamp;
}

function formatDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function wallTimeMatches(instant: Date, timezone: string, expected: ZonedWallTime): boolean {
  const actual = readZonedWallTime(instant, timezone);
  return (
    actual.year === expected.year &&
    actual.month === expected.month &&
    actual.day === expected.day &&
    actual.hour === expected.hour &&
    actual.minute === expected.minute
  );
}

export function getDateInTimezone(instant: Date, timezone: string): string {
  const wallTime = readZonedWallTime(instant, timezone);
  return formatDateParts(wallTime.year, wallTime.month, wallTime.day);
}

export function getWeekdayOfDateString(date: string): number {
  return new Date(parseDateString(date)).getUTCDay();
}

export function addDaysToDateString(date: string, days: number): string {
  if (!Number.isInteger(days)) throw new TypeError("Expected an integer number of days.");
  const parsed = new Date(parseDateString(date));
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return formatDateParts(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, parsed.getUTCDate());
}

const minuteMs = 60_000;

// Starts skip gaps and use the first occurrence of a repeated time. Range
// boundaries in a gap snap to the transition, so skipped minutes have no extent.
export function zonedWallTimeToUtc(
  date: string,
  minuteOfDay: number,
  timezone: string,
  boundary?: "earliest" | "latest",
): Date | null {
  if (!isIanaTimezone(timezone) || !Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay > 1439) {
    return null;
  }

  let dateTimestamp: number;
  try {
    dateTimestamp = parseDateString(date);
  } catch {
    return null;
  }

  return wallTimestampToUtc(dateTimestamp + minuteOfDay * minuteMs, timezone, boundary);
}

function wallTimestampToUtc(wallTimeAsUtc: number, timezone: string, boundary?: "earliest" | "latest"): Date | null {
  const wallTime = new Date(wallTimeAsUtc);
  const expected = {
    year: wallTime.getUTCFullYear(),
    month: wallTime.getUTCMonth() + 1,
    day: wallTime.getUTCDate(),
    hour: wallTime.getUTCHours(),
    minute: wallTime.getUTCMinutes(),
  };
  const firstOffset = getTimezoneOffsetMs(new Date(wallTimeAsUtc), timezone);
  const firstCandidate = new Date(wallTimeAsUtc - firstOffset);
  const secondOffset = getTimezoneOffsetMs(firstCandidate, timezone);
  const secondCandidate = new Date(wallTimeAsUtc - secondOffset);
  const adjacentOffsets = [-86_400_000, 0, 86_400_000].map((adjustment) =>
    getTimezoneOffsetMs(new Date(wallTimeAsUtc + adjustment), timezone),
  );
  const candidates = [
    firstCandidate,
    secondCandidate,
    ...adjacentOffsets.map((offset) => new Date(wallTimeAsUtc - offset)),
  ];
  const validCandidates = candidates
    .filter((candidate) => wallTimeMatches(candidate, timezone, expected))
    .map((candidate) => candidate.getTime());
  if (validCandidates.length > 0) {
    return new Date(boundary === "latest" ? Math.max(...validCandidates) : Math.min(...validCandidates));
  }
  if (!boundary) return null;

  const candidateMinutes = candidates.map((candidate) => candidate.getTime() / 60_000);
  let before = Math.min(...candidateMinutes);
  let after = Math.max(...candidateMinutes);
  const wallTimeAt = (minute: number) => {
    const instant = new Date(minute * 60_000);
    return instant.getTime() + getTimezoneOffsetMs(instant, timezone);
  };
  if (wallTimeAt(before) >= wallTimeAsUtc || wallTimeAt(after) <= wallTimeAsUtc) return null;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (wallTimeAt(middle) < wallTimeAsUtc) before = middle;
    else after = middle;
  }
  return new Date(after * 60_000);
}

type WallSegment = { startUtc: number; startMinute: number; endMinute: number };

function wallSegments(date: string, timezone: string): WallSegment[] {
  const start = zonedWallTimeToUtc(date, 0, timezone, "earliest");
  if (!start) return [];
  // The next midnight is an internal boundary, which can fall outside the public date format.
  const end = wallTimestampToUtc(parseDateString(date) + 1440 * minuteMs, timezone, "latest");
  if (!end || start >= end) return [];
  if (end.getTime() - start.getTime() === 1440 * minuteMs) {
    return [{ startUtc: start.getTime(), startMinute: 0, endMinute: 1440 }];
  }

  const segments: WallSegment[] = [];
  for (let time = start.getTime(); time < end.getTime(); time += minuteMs) {
    const wall = readZonedWallTime(new Date(time), timezone);
    if (formatDateParts(wall.year, wall.month, wall.day) !== date) continue;
    const minute = wall.hour * 60 + wall.minute;
    const previous = segments.at(-1);
    if (previous?.endMinute === minute && previous.startUtc + (minute - previous.startMinute) * minuteMs === time) {
      previous.endMinute++;
    } else {
      segments.push({ startUtc: time, startMinute: minute, endMinute: minute + 1 });
    }
  }
  return segments;
}

export function createZonedWallCalendar(timezone: string) {
  const dates = new Map<string, WallSegment[]>();
  function day(date: string) {
    let segments = dates.get(date);
    if (!segments) {
      segments = wallSegments(date, timezone);
      dates.set(date, segments);
    }
    return segments;
  }

  return {
    hasFold(date: string) {
      const segments = day(date);
      return segments.some((segment, index) => index > 0 && segment.startMinute < segments[index - 1].endMinute);
    },
    start(date: string, minute: number) {
      const segment = day(date).find(part => part.startMinute <= minute && minute < part.endMinute);
      return segment ? new Date(segment.startUtc + (minute - segment.startMinute) * minuteMs) : null;
    },
    intervals(date: string, startMinute: number, endMinute: number) {
      const intervals: { start: Date; end: Date }[] = [];
      for (const segment of day(date)) {
        const from = Math.max(startMinute, segment.startMinute);
        const to = Math.min(endMinute, segment.endMinute);
        if (from >= to) continue;
        const start = segment.startUtc + (from - segment.startMinute) * minuteMs;
        const end = new Date(segment.startUtc + (to - segment.startMinute) * minuteMs);
        const previous = intervals.at(-1);
        if (previous?.end.getTime() === start) previous.end = end;
        else intervals.push({ start: new Date(start), end });
      }
      return intervals;
    },
  };
}

/** Return the actual instants covered by a local interval, including both occurrences during a fold. */
export function zonedWallTimeIntervals(date: string, startMinute: number, endMinute: number, timezone: string) {
  return createZonedWallCalendar(timezone).intervals(date, startMinute, endMinute);
}

// Node and browsers disagree about narrow spaces, which would redraw the page after loading.
const plain = (text: string) => text.replace(/[\u2009\u202f\u00a0]/g, " ");
const dayAndTime = { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" } as const;

// "16:00" for people who read the clock that way.
const clock = (h24: boolean): Intl.DateTimeFormatOptions => h24 ? { hourCycle: "h23", hour: "2-digit" } : {};

/** Date and time only. Say the zone once per page with zoneName, not after every time. */
export function formatInstant(instant: Date, timezone: string, h24 = false): string {
  return plain(new Intl.DateTimeFormat("en-US", { ...dayAndTime, ...clock(h24), timeZone: timezone }).format(instant));
}

/** "Tue, Jan 5, 2027, 3:00 – 3:30 PM" */
export function formatSpan(start: Date, end: Date, timezone: string, h24 = false): string {
  return plain(new Intl.DateTimeFormat("en-US", { ...dayAndTime, ...clock(h24), timeZone: timezone }).formatRange(start, end));
}

// Browsers and databases still list some cities under an old name. People look for today's.
const renamed: Record<string, string> = {
  Asmera: "Asmara", Calcutta: "Kolkata", Coral_Harbour: "Atikokan", Enderbury: "Kanton", Faeroe: "Faroe", Godthab: "Nuuk",
  Katmandu: "Kathmandu", Kiev: "Kyiv", Ponape: "Pohnpei", Rangoon: "Yangon", Saigon: "Ho Chi Minh City", Truk: "Chuuk",
};

/** The city of a zone such as "Asia/Calcutta", as it is called today: "Kolkata". */
export function zoneCity(timezone: string): string {
  const city = timezone.split("/").at(-1)!;
  return (renamed[city] ?? city).replaceAll("_", " ");
}

/** "Berlin time (GMT+1)" */
export function zoneName(timezone: string, at = new Date()): string {
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "shortOffset" })
    .formatToParts(at).find(part => part.type === "timeZoneName")?.value ?? timezone;
  if (!timezone.includes("/") || timezone.startsWith("Etc/")) return timezone === "UTC" ? "UTC" : offset;
  return `${zoneCity(timezone)} time (${offset})`;
}

/** A calendar day without a time, such as 2027-01-05. */
export function formatDay(day: string): string {
  return plain(new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`)));
}

/** Minutes after midnight as "9:00 AM". */
export function formatMinute(minute: number, h24 = false): string {
  return plain(new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", ...clock(h24), timeZone: "UTC" }).format(new Date(minute * minuteMs)));
}

export function formatTimeInTimezone(instant: Date, timezone: string, h24 = false): string {
  return plain(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", ...clock(h24) }).format(instant));
}

/** "9:00 – 9:30 AM" */
export function formatTimeSpan(start: Date, end: Date, timezone: string, h24 = false): string {
  return plain(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", ...clock(h24) }).formatRange(start, end));
}

/** Minutes after midnight on the wall clock of a zone. */
export function getMinuteInTimezone(instant: Date, timezone: string): number {
  const wallTime = readZonedWallTime(instant, timezone);
  return wallTime.hour * 60 + wallTime.minute;
}
