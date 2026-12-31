import { and, eq } from "drizzle-orm";

import { invalidSlugMessage, normalizeSlug, slugProblem } from "./profile-validation";
import { getDb } from "./db";
import { availabilityRange, eventType, handedPage, type EventQuestion, type ReminderTime } from "./schema";

export const invalidEventDetailsMessage = "Check the event details.";
export const invalidQuestionDetailsMessage = "Check the question.";
export const changedElsewhereMessage = "This was changed somewhere else. Reload to see the newest version, then make your change again.";
export const invalidAvailabilityDetailsMessage = "Check your hours.";

export type EventTypeInput = {
  name: string;
  description: string | null;
  durationMinutes: number;
  location: string | null;
  slug: string;
  active: boolean;
  /** Left out by older callers, which leaves it as it is. */
  requireEmailCode?: boolean;
  bringsOthers?: boolean;
};

export type QuestionInput = {
  label: string;
  questionType: "short_text" | "long_text" | "single_choice";
  options: string[] | null;
  required: boolean;
};

export type AvailabilityInput = {
  weekday: number;
  startMinute: number;
  endMinute: number;
};

export type AvailabilityRules = {
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  minimumNoticeHours: number;
  bookingHorizonDays: number;
  startTimeIncrementMinutes: number | null;
  dailyMeetingLimit: number | null;
  weeklyMeetingLimit: number | null;
  monthlyMeetingLimit: number | null;
};

export const defaultAvailabilityRules: AvailabilityRules = {
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  minimumNoticeHours: 0,
  bookingHorizonDays: 60,
  startTimeIncrementMinutes: null,
  dailyMeetingLimit: null,
  weeklyMeetingLimit: null,
  monthlyMeetingLimit: null,
};

export type AvailabilityOverrideInput = {
  date: string;
  unavailable: boolean;
  ranges: { startMinute: number; endMinute: number }[];
};

export type BlockedTimeInput = {
  date: string;
  startMinute: number;
  endMinute: number;
  note: string | null;
};

type Validated<T> = { ok: true; value: T } | { ok: false; error: string; field?: "slug" | "options" };

export const invalidAvailabilityRulesMessage =
  "Enter valid buffers, notice, booking horizon, start-time increment and meeting limits.";
export const invalidAvailabilityOverrideMessage = "Enter valid date hours.";
export const invalidOverrideDateMessage = "Choose a date.";
export const overlappingAvailabilityOverrideMessage = "Times for the same day must not overlap.";
export const invalidBlockedTimeMessage = "Enter the blocked date and the times to block.";
export const invalidBlockedTimeNoteMessage = "Keep the note under 200 characters.";

export const maxAvailabilityOverrides = 200;
export const maxBlockedTimes = 200;

const maxAvailabilityOverrideRanges = 10;

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function hasOnlyKeys(body: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(body).every((key) => keys.includes(key));
}

function normalizeOptionalText(value: unknown, maxLength: number): string | null | "invalid" {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return "invalid";
  const text = value.trim();
  return text.length <= maxLength ? (text.length === 0 ? null : text) : "invalid";
}

/** Where a meeting is. Undefined when it is no text or too long. */
export function normalizePlace(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > 500) return undefined;
  return value.trim() || null;
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

export function validateEventInput(body: Record<string, unknown>): Validated<EventTypeInput> {
  if (
    typeof body.name !== "string" ||
    body.name.trim().length < 1 ||
    body.name.trim().length > 80 ||
    typeof body.durationMinutes !== "number" ||
    !Number.isInteger(body.durationMinutes) ||
    body.durationMinutes < 5 ||
    body.durationMinutes > 480 ||
    typeof body.active !== "boolean" ||
    (body.requireEmailCode !== undefined && typeof body.requireEmailCode !== "boolean") ||
    (body.bringsOthers !== undefined && typeof body.bringsOthers !== "boolean") ||
    (body.team !== undefined && typeof body.team !== "boolean")
  ) {
    return { ok: false, error: invalidEventDetailsMessage };
  }

  const description = normalizeOptionalText(body.description, 2000);
  const location = normalizeOptionalText(body.location, 500);
  const slug = normalizeSlug(body.slug);
  if (description === "invalid" || location === "invalid" || slug === null) {
    return slug === null ? { ok: false, error: slugProblem(body.slug), field: "slug" } : { ok: false, error: invalidEventDetailsMessage };
  }

  return {
    ok: true,
    value: {
      name: body.name.trim(),
      description,
      durationMinutes: body.durationMinutes,
      location,
      slug,
      active: body.active,
      ...(typeof body.requireEmailCode === "boolean" ? { requireEmailCode: body.requireEmailCode } : {}),
      ...(typeof body.bringsOthers === "boolean" ? { bringsOthers: body.bringsOthers } : {}),
      ...(typeof body.team === "boolean" ? { team: body.team } : {}),
    },
  };
}

export function validateUsernameInput(value: unknown): Validated<string> {
  const username = normalizeSlug(value);
  return username === null ? { ok: false, error: invalidSlugMessage } : { ok: true, value: username };
}

export function validateQuestionInput(body: Record<string, unknown>): Validated<QuestionInput> {
  const questionTypes = ["short_text", "long_text", "single_choice"] as const;
  if (
    typeof body.label !== "string" ||
    body.label.trim().length < 1 ||
    body.label.trim().length > 160 ||
    typeof body.questionType !== "string" ||
    !questionTypes.includes(body.questionType as (typeof questionTypes)[number]) ||
    typeof body.required !== "boolean"
  ) {
    return { ok: false, error: invalidQuestionDetailsMessage };
  }

  const questionType = body.questionType as QuestionInput["questionType"];
  let options: string[] | null = null;
  if (body.options !== null && body.options !== undefined) {
    if (!Array.isArray(body.options) || questionType !== "single_choice") {
      return { ok: false, error: invalidQuestionDetailsMessage };
    }
    if (body.options.length < 1 || body.options.length > 20 || body.options.some((option) => typeof option !== "string" || option.trim().length === 0)) {
      return { ok: false, error: "Single-choice questions need 1–20 non-empty options." };
    }
    options = body.options.map((option) => (option as string).trim());
    const seen = new Set<string>();
    for (const option of options) {
      if (seen.has(option.toLowerCase())) return { ok: false, error: `“${option}” is in the list twice. Each choice must be different.`, field: "options" };
      seen.add(option.toLowerCase());
    }
  } else if (questionType === "single_choice") {
    return { ok: false, error: "Single-choice questions need 1–20 non-empty options." };
  }

  return {
    ok: true,
    value: { label: body.label.trim(), questionType, options, required: body.required },
  };
}

const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function validateAvailabilityInput(body: Record<string, unknown>): Validated<AvailabilityInput[]> {
  if (!Array.isArray(body.ranges)) return { ok: false, error: invalidAvailabilityDetailsMessage };
  if (body.ranges.length === 0) return { ok: false, error: "Add at least one time range." };

  const ranges: AvailabilityInput[] = [];
  for (const item of body.ranges) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: invalidAvailabilityDetailsMessage };
    }
    const range = item as Record<string, unknown>;
    if (!hasOnlyKeys(range, ["weekday", "startMinute", "endMinute"])) {
      return { ok: false, error: invalidAvailabilityDetailsMessage };
    }
    if (
      typeof range.weekday !== "number" ||
      !Number.isInteger(range.weekday) ||
      range.weekday < 0 ||
      range.weekday > 6
    ) {
      return { ok: false, error: "Choose a day of the week." };
    }
    if (
      typeof range.startMinute !== "number" ||
      !Number.isInteger(range.startMinute) ||
      range.startMinute < 0 ||
      range.startMinute > 1439 ||
      typeof range.endMinute !== "number" ||
      !Number.isInteger(range.endMinute) ||
      range.endMinute < 0 ||
      range.endMinute > 1439 ||
      range.endMinute <= range.startMinute
    ) {
      return { ok: false, error: `${weekdayNames[range.weekday]}: the end time must be after the start time.` };
    }
    ranges.push({ weekday: range.weekday, startMinute: range.startMinute, endMinute: range.endMinute });
  }

  ranges.sort((left, right) => left.weekday - right.weekday || left.startMinute - right.startMinute);
  for (let index = 1; index < ranges.length; index += 1) {
    const current = ranges[index];
    const previous = ranges[index - 1];
    if (current.weekday === previous.weekday && current.startMinute < previous.endMinute) {
      return { ok: false, error: `${weekdayNames[current.weekday]}: two time ranges overlap.` };
    }
  }

  return { ok: true, value: ranges };
}

export function validateAvailabilityRulesInput(body: Record<string, unknown>): Validated<AvailabilityRules> {
  const validLimit = (value: unknown) => value === null || (
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100
  );
  if (
    typeof body.bufferBeforeMinutes !== "number" ||
    !Number.isInteger(body.bufferBeforeMinutes) ||
    body.bufferBeforeMinutes < 0 ||
    body.bufferBeforeMinutes > 120 ||
    typeof body.bufferAfterMinutes !== "number" ||
    !Number.isInteger(body.bufferAfterMinutes) ||
    body.bufferAfterMinutes < 0 ||
    body.bufferAfterMinutes > 120 ||
    typeof body.minimumNoticeHours !== "number" ||
    !Number.isInteger(body.minimumNoticeHours) ||
    body.minimumNoticeHours < 0 ||
    body.minimumNoticeHours > 720 ||
    typeof body.bookingHorizonDays !== "number" ||
    !Number.isInteger(body.bookingHorizonDays) ||
    body.bookingHorizonDays < 1 ||
    body.bookingHorizonDays > 365 ||
    !(body.startTimeIncrementMinutes === null || [5, 10, 15, 20, 30, 45, 60].includes(body.startTimeIncrementMinutes as number)) ||
    !validLimit(body.dailyMeetingLimit) ||
    !validLimit(body.weeklyMeetingLimit) ||
    !validLimit(body.monthlyMeetingLimit)
  ) {
    return { ok: false, error: invalidAvailabilityRulesMessage };
  }

  return {
    ok: true,
    value: {
      bufferBeforeMinutes: body.bufferBeforeMinutes,
      bufferAfterMinutes: body.bufferAfterMinutes,
      minimumNoticeHours: body.minimumNoticeHours,
      bookingHorizonDays: body.bookingHorizonDays,
      startTimeIncrementMinutes: body.startTimeIncrementMinutes as number | null,
      dailyMeetingLimit: body.dailyMeetingLimit as number | null,
      weeklyMeetingLimit: body.weeklyMeetingLimit as number | null,
      monthlyMeetingLimit: body.monthlyMeetingLimit as number | null,
    },
  };
}

const meetingLimits = ["dailyMeetingLimit", "weeklyMeetingLimit", "monthlyMeetingLimit"] as const;

/** What an event type has of its own. A left out rule is as usual, and only a number can limit its meetings: the usual limit counts anyway. */
export function validateEventLimits(value: unknown): Validated<Partial<AvailabilityRules>> {
  const wrong = { ok: false as const, error: invalidAvailabilityRulesMessage };
  if (!value || typeof value !== "object" || Array.isArray(value)) return wrong;
  const own = value as Record<string, unknown>;
  if (!hasOnlyKeys(own, Object.keys(defaultAvailabilityRules)) || meetingLimits.some(key => key in own && own[key] === null)) return wrong;
  const checked = validateAvailabilityRulesInput({ ...defaultAvailabilityRules, ...own });
  return checked.ok ? { ok: true, value: own as Partial<AvailabilityRules> } : wrong;
}

export const maxHoursSets = 20;
const usualName = "usual hours";
/** Null when it is empty, too long, or what the app calls the hours without a name. */
export function normalizeHoursName(value: unknown) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return name && name.length <= 60 && name.toLowerCase() !== usualName ? name : null;
}
export const invalidHoursName = () => Response.json({ error: "Enter a name of up to 60 characters, other than “Usual hours”.", field: "name" }, { status: 400 });
export const hoursNameTaken = () => Response.json({ error: "You have hours with this name already.", field: "name" }, { status: 409 });

export const maxReminders = 3;
/** Up to three, from 10 minutes to one week before, the earliest first. */
export function validateReminders(value: unknown): Validated<ReminderTime[]> {
  if (!Array.isArray(value) || value.length > maxReminders) return { ok: false, error: `An event type can have up to ${maxReminders} reminders.` };
  const own: ReminderTime[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || !hasOnlyKeys(item, ["minutes", "host"]) || !Number.isInteger(item.minutes) || item.minutes < 10 || item.minutes > 10_080 || typeof item.host !== "boolean") {
      return { ok: false, error: "Choose a time from 10 minutes to one week before the meeting." };
    }
    if (own.some(({ minutes }) => minutes === item.minutes)) return { ok: false, error: "Two reminders are at the same time. Change or remove one." };
    own.push({ minutes: item.minutes, host: item.host });
  }
  return { ok: true, value: own.sort((a, b) => b.minutes - a.minutes) };
}

export const maxQuestions = 20;

/** The whole list of one event type. A question it has already keeps its ID. */
export function validateQuestions(value: unknown, known: EventQuestion[]): Validated<EventQuestion[]> {
  if (!Array.isArray(value)) return { ok: false, error: invalidQuestionDetailsMessage };
  if (value.length > maxQuestions) return { ok: false, error: `An event type can have up to ${maxQuestions} questions.` };
  const questions: EventQuestion[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || !hasOnlyKeys(item, ["id", "label", "questionType", "options", "required"])) return { ok: false, error: invalidQuestionDetailsMessage };
    const checked = validateQuestionInput(item);
    if (!checked.ok) return checked;
    const same = known.some(({ id }) => id === item.id) && !questions.some(({ id }) => id === item.id);
    questions.push({ id: same ? item.id : crypto.randomUUID(), ...checked.value });
  }
  return { ok: true, value: questions };
}

export function validateAvailabilityOverrideInput(body: Record<string, unknown>): Validated<AvailabilityOverrideInput> {
  if (!isCalendarDate(body.date)) return { ok: false, error: invalidOverrideDateMessage };
  if (typeof body.unavailable !== "boolean" || !Array.isArray(body.ranges)) {
    return { ok: false, error: invalidAvailabilityOverrideMessage };
  }

  if (body.unavailable) {
    if (body.ranges.length > 0) return { ok: false, error: invalidAvailabilityOverrideMessage };
    return { ok: true, value: { date: body.date, unavailable: true, ranges: [] } };
  }

  if (body.ranges.length < 1 || body.ranges.length > maxAvailabilityOverrideRanges) {
    return { ok: false, error: invalidAvailabilityOverrideMessage };
  }

  const ranges: AvailabilityOverrideInput["ranges"] = [];
  for (const item of body.ranges) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: invalidAvailabilityOverrideMessage };
    }
    const range = item as Record<string, unknown>;
    if (
      typeof range.startMinute !== "number" ||
      !Number.isInteger(range.startMinute) ||
      range.startMinute < 0 ||
      range.startMinute > 1439 ||
      typeof range.endMinute !== "number" ||
      !Number.isInteger(range.endMinute) ||
      range.endMinute < 0 ||
      range.endMinute > 1439 ||
      range.endMinute <= range.startMinute
    ) {
      return { ok: false, error: invalidAvailabilityOverrideMessage };
    }
    ranges.push({ startMinute: range.startMinute, endMinute: range.endMinute });
  }

  ranges.sort((left, right) => left.startMinute - right.startMinute);
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index].startMinute < ranges[index - 1].endMinute) {
      return { ok: false, error: overlappingAvailabilityOverrideMessage };
    }
  }

  return { ok: true, value: { date: body.date, unavailable: false, ranges } };
}

export function validateBlockedTimeInput(body: Record<string, unknown>): Validated<BlockedTimeInput> {
  if (
    !isCalendarDate(body.date) ||
    typeof body.startMinute !== "number" ||
    !Number.isInteger(body.startMinute) ||
    body.startMinute < 0 ||
    body.startMinute > 1439 ||
    typeof body.endMinute !== "number" ||
    !Number.isInteger(body.endMinute) ||
    body.endMinute < 0 ||
    body.endMinute > 1439 ||
    body.endMinute <= body.startMinute
  ) {
    return { ok: false, error: invalidBlockedTimeMessage };
  }

  const note = normalizeOptionalText(body.note, 200);
  if (note === "invalid") return { ok: false, error: invalidBlockedTimeNoteMessage };

  return {
    ok: true,
    value: { date: body.date, startMinute: body.startMinute, endMinute: body.endMinute, note },
  };
}

export async function getOrCreateEventType(userId: string) {
  const database = getDb();
  const existing = await database.select().from(eventType).where(and(eq(eventType.userId, userId), eq(eventType.isDefault, true))).limit(1);
  if (existing[0]) return existing[0];

  // Somebody who left may have handed their first page over. Its address keeps leading there.
  const [handed] = await database.select({ slug: handedPage.slug }).from(handedPage).where(and(eq(handedPage.userId, userId), eq(handedPage.slug, "30min"))).limit(1);
  const inserted = await database
    .insert(eventType)
    .values({
      id: crypto.randomUUID(),
      userId,
      name: "30 Minute Meeting",
      description: null,
      durationMinutes: 30,
      location: null,
      slug: handed ? "30min-new" : "30min",
      active: false,
      isDefault: true,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];

  const current = await database.select().from(eventType).where(and(eq(eventType.userId, userId), eq(eventType.isDefault, true))).limit(1);
  if (!current[0]) throw new Error("Event type could not be created.");
  return current[0];
}

export async function ensureAvailabilityDefaults(userId: string) {
  const database = getDb();
  const existing = await database
    .select({ id: availabilityRange.id })
    .from(availabilityRange)
    .where(eq(availabilityRange.userId, userId))
    .limit(1);
  if (existing[0]) return;

  await database
    .insert(availabilityRange)
    .values(
      [1, 2, 3, 4, 5].map((weekday) => ({
        id: crypto.randomUUID(),
        userId,
        weekday,
        startMinute: 540,
        endMinute: 1020,
      })),
    )
    .onConflictDoNothing({
      target: [
        availabilityRange.userId,
        availabilityRange.weekday,
        availabilityRange.startMinute,
        availabilityRange.endMinute,
      ],
    });
}

export async function ensureSchedulingDefaults(userId: string) {
  await getOrCreateEventType(userId);
  await ensureAvailabilityDefaults(userId);
}

export async function getQuestions(eventTypeId: string): Promise<EventQuestion[]> {
  const [event] = await getDb().select({ questions: eventType.questions }).from(eventType).where(eq(eventType.id, eventTypeId)).limit(1);
  return event?.questions ?? [];
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "23505") {
    if (!constraint) return true;
    return "constraint" in error && error.constraint === constraint;
  }
  return "cause" in error && isUniqueViolation(error.cause, constraint);
}
