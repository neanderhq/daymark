import { pgTable, text, timestamp, integer, boolean, jsonb, uniqueIndex, index, check, primaryKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import { session, user } from "./auth-schema";
import type { AvailabilityRules } from "./scheduling";

export * from "./auth-schema";

export type BookingQuestionType = "short_text" | "long_text" | "single_choice";

/** A question that guests answer when they book. */
export type EventQuestion = { id: string; label: string; questionType: BookingQuestionType; options: string[] | null; required: boolean };

type OpenHours = { startMinute: number; endMinute: number };
/** Hours with a name, for some event types. Without one, an event type uses the usual hours. */
export const hoursSet = pgTable(
  "hours_set",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ranges: jsonb("ranges").$type<(OpenHours & { weekday: number })[]>().notNull(),
    /** Dates with other hours than their weekday. Closed days and blocked times are the usual ones. */
    days: jsonb("days").$type<{ date: string; ranges: OpenHours[] }[]>().default([]).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("hours_set_userId_name_unique").on(table.userId, sql`lower(${table.name})`)],
);

/** `host` is true when the host gets this one too. */
export type ReminderTime = { minutes: number; host: boolean };
/** For new event types, polls and links with fixed times. */
export const usualReminders: ReminderTime[] = [{ minutes: 1440, host: false }, { minutes: 60, host: false }];

export const eventType = pgTable(
  "event_type",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    durationMinutes: integer("duration_minutes").notNull(),
    location: text("location"),
    slug: text("slug").notNull(),
    active: boolean("active").default(true).notNull(),
    requireEmailCode: boolean("require_email_code").default(false).notNull(),
    /** Guests can add up to five people. They confirm their own email first. */
    bringsOthers: boolean("brings_others").default(false).notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    /** Colleagues find it under "Team". They can send its link and copy it, and don't see who booked. */
    team: boolean("team").default(false).notNull(),
    /** Empty for the usual hours. */
    hoursSetId: text("hours_set_id").references(() => hoursSet.id),
    /** Only what this event type has of its own. Everything else is as usual. */
    limits: jsonb("limits").$type<Partial<AvailabilityRules>>().default({}).notNull(),
    questions: jsonb("questions").$type<EventQuestion[]>().default([]).notNull(),
    reminders: jsonb("reminders").$type<ReminderTime[]>().default(usualReminders).notNull(),
    /** Meetings keep the name and the place of an event type that was deleted, so its row stays. */
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("event_type_default_owner_idx").on(table.userId).where(sql`${table.isDefault}`),
    uniqueIndex("event_type_userId_slug_unique").on(table.userId, table.slug).where(sql`${table.deletedAt} is null`),
  ],
);

/** The one list for all event types, from before each had its own. Kept for a rollback only. */
export const bookingQuestion = pgTable(
  "booking_question",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    questionType: text("question_type").$type<BookingQuestionType>().notNull(),
    options: jsonb("options").$type<string[]>(),
    required: boolean("required").default(false).notNull(),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("booking_question_userId_idx").on(table.userId)],
);

/** The address of a booking page whose owner left. It keeps opening the page, which a colleague has now. */
export const handedPage = pgTable(
  "handed_page",
  {
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    eventTypeId: text("event_type_id").notNull().references(() => eventType.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.slug] })],
);

export type ShareLevel = "read" | "manage";
/** Somebody lets one colleague open all their bookings. Contacts stay private. */
export const bookingShare = pgTable(
  "booking_share",
  {
    ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    viewerId: text("viewer_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    level: text("level").$type<ShareLevel>().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.viewerId] }),
    index("booking_share_viewerId_idx").on(table.viewerId),
    check("booking_share_level_check", sql`${table.level} in ('read', 'manage')`),
    check("booking_share_others_check", sql`${table.ownerId} <> ${table.viewerId}`),
  ],
);

export const availabilityRange = pgTable(
  "availability_range",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    weekday: integer("weekday").notNull(),
    startMinute: integer("start_minute").notNull(),
    endMinute: integer("end_minute").notNull(),
  },
  (table) => [
    index("availability_range_userId_idx").on(table.userId),
    uniqueIndex("availability_range_userId_weekday_start_end_unique").on(
      table.userId,
      table.weekday,
      table.startMinute,
      table.endMinute,
    ),
  ],
);

export type BookingStatus = "active" | "cancelled";
export type BookingCancellationActor = "host" | "invitee";
export type BookingRescheduleHistoryEntry = { startUtc: string; endUtc: string };
export type PollStatus = "open" | "closed";
export type BookingLinkKind = "event_type" | "one_off";
export type BookingLinkStatus = "active" | "used" | "deleted";

export type AvailabilityOverrideKind = "available" | "unavailable";

export const availabilityOverride = pgTable(
  "availability_override",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    kind: text("kind").$type<AvailabilityOverrideKind>().notNull(),
    startMinute: integer("start_minute"),
    endMinute: integer("end_minute"),
  },
  (table) => [index("availability_override_userId_date_idx").on(table.userId, table.date)],
);

export const blockedTime = pgTable(
  "blocked_time",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    startMinute: integer("start_minute").notNull(),
    endMinute: integer("end_minute").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("blocked_time_userId_date_idx").on(table.userId, table.date)],
);

export const availabilityRule = pgTable(
  "availability_rule",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    bufferBeforeMinutes: integer("buffer_before_minutes").default(0).notNull(),
    bufferAfterMinutes: integer("buffer_after_minutes").default(0).notNull(),
    minimumNoticeHours: integer("minimum_notice_hours").default(0).notNull(),
    bookingHorizonDays: integer("booking_horizon_days").default(60).notNull(),
    startTimeIncrementMinutes: integer("start_time_increment_minutes"),
    dailyMeetingLimit: integer("daily_meeting_limit"),
    weeklyMeetingLimit: integer("weekly_meeting_limit"),
    monthlyMeetingLimit: integer("monthly_meeting_limit"),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [uniqueIndex("availability_rule_userId_unique").on(table.userId)],
);

export const booking = pgTable(
  "booking",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    eventTypeId: text("event_type_id")
      .references(() => eventType.id, { onDelete: "cascade" }),
    inviteeName: text("invitee_name").notNull(),
    inviteeEmail: text("invitee_email").notNull(),
    inviteeTimezone: text("invitee_timezone").notNull(),
    limitNotifications: boolean("limit_notifications").default(false).notNull(),
    startUtc: timestamp("start_utc").notNull(),
    endUtc: timestamp("end_utc").notNull(),
    status: text("status").$type<BookingStatus>().default("active").notNull(),
    cancelledAt: timestamp("cancelled_at"),
    cancellationActor: text("cancellation_actor").$type<BookingCancellationActor>(),
    cancellationReason: text("cancellation_reason"),
    rescheduleHistory: jsonb("reschedule_history").$type<BookingRescheduleHistoryEntry[]>().default([]).notNull(),
    /** Only when this meeting has a place of its own. Empty text means that it has none. */
    location: text("location"),
    /** Every change of the place or the host counts like a move, so emails, calendars and the reminder know the newest version. */
    placeChanges: integer("place_changes").default(0).notNull(),
    /** What its event type said when it was booked. Empty for meetings from before reminders could be chosen: they keep one, five minutes before. */
    reminders: jsonb("reminders").$type<ReminderTime[]>(),
    /** The guest turned them off on the booking page. */
    remindersOff: boolean("reminders_off").default(false).notNull(),
    /** How many people the guest added so far, also when they were taken off again. */
    broughtEver: integer("brought_ever").default(0).notNull(),
    /** Addresses that took themselves off. The guest can't add them again. */
    broughtLeft: jsonb("brought_left").$type<string[]>().default([]).notNull(),
    confirmationToken: text("confirmation_token").notNull(),
    pollId: text("poll_id").references(() => poll.id, { onDelete: "set null" }),
    bookingLinkId: text("booking_link_id").references(() => bookingLink.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("booking_hostId_startUtc_idx").on(table.hostId, table.startUtc),
    uniqueIndex("booking_confirmationToken_unique").on(table.confirmationToken),
    index("booking_pollId_idx").on(table.pollId),
    uniqueIndex("booking_bookingLinkId_unique").on(table.bookingLinkId),
  ],
);

export const contact = pgTable(
  "contact",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("contact_hostId_email_unique").on(table.hostId, table.email),
    check("contact_email_lowercase_check", sql`${table.email} = lower(${table.email})`),
  ],
);

export const bookingAnswer = pgTable(
  "booking_answer",
  {
    id: text("id").primaryKey(),
    bookingId: text("booking_id")
      .notNull()
      .references(() => booking.id, { onDelete: "cascade" }),
    questionId: text("question_id").references(() => bookingQuestion.id, { onDelete: "set null" }),
    questionLabel: text("question_label").notNull(),
    answer: text("answer").notNull(),
    position: integer("position").notNull(),
  },
  (table) => [index("booking_answer_bookingId_idx").on(table.bookingId)],
);

export const poll = pgTable(
  "poll",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    durationMinutes: integer("duration_minutes").notNull(),
    location: text("location"),
    token: text("token").notNull(),
    showVotes: boolean("show_votes").default(false).notNull(),
    status: text("status").$type<PollStatus>().default("open").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("poll_token_unique").on(table.token),
    index("poll_hostId_idx").on(table.hostId),
  ],
);

export const bookingLink = pgTable(
  "booking_link",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    kind: text("kind").$type<BookingLinkKind>().notNull(),
    status: text("status").$type<BookingLinkStatus>().default("active").notNull(),
    eventTypeId: text("event_type_id").references(() => eventType.id, { onDelete: "cascade" }),
    meetingName: text("meeting_name"),
    durationMinutes: integer("duration_minutes"),
    description: text("description"),
    location: text("location"),
    proposedStarts: timestamp("proposed_starts", { mode: "date" }).array(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("booking_link_token_unique").on(table.token),
    index("booking_link_hostId_idx").on(table.hostId),
    index("booking_link_eventTypeId_idx").on(table.eventTypeId),
    check("booking_link_kind_check", sql`${table.kind} in ('event_type', 'one_off')`),
    check("booking_link_status_check", sql`${table.status} in ('active', 'used', 'deleted')`),
    check(
      "booking_link_details_check",
      sql`(${table.kind} = 'event_type' and ${table.eventTypeId} is not null and ${table.meetingName} is null and ${table.durationMinutes} is null and ${table.description} is null and ${table.location} is null and ${table.proposedStarts} is null) or (${table.kind} = 'one_off' and ${table.eventTypeId} is null and ${table.meetingName} is not null and ${table.durationMinutes} is not null and ${table.durationMinutes} > 0 and ${table.proposedStarts} is not null and cardinality(${table.proposedStarts}) between 1 and 20)`,
    ),
  ],
);

export const pollOption = pgTable(
  "poll_option",
  {
    id: text("id").primaryKey(),
    pollId: text("poll_id")
      .notNull()
      .references(() => poll.id, { onDelete: "cascade" }),
    startUtc: timestamp("start_utc").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("poll_option_pollId_startUtc_unique").on(table.pollId, table.startUtc),
    index("poll_option_pollId_idx").on(table.pollId),
  ],
);

export const pollVote = pgTable(
  "poll_vote",
  {
    id: text("id").primaryKey(),
    pollId: text("poll_id")
      .notNull()
      .references(() => poll.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    timezone: text("timezone"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("poll_vote_pollId_email_unique").on(table.pollId, table.email),
    check("poll_vote_email_lowercase_check", sql`${table.email} = lower(${table.email})`),
    index("poll_vote_pollId_idx").on(table.pollId),
  ],
);

export const pollVoteOption = pgTable(
  "poll_vote_option",
  {
    voteId: text("vote_id")
      .notNull()
      .references(() => pollVote.id, { onDelete: "cascade" }),
    optionId: text("option_id")
      .notNull()
      .references(() => pollOption.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.voteId, table.optionId] }),
    index("poll_vote_option_optionId_idx").on(table.optionId),
  ],
);

export const bookingAttendee = pgTable(
  "booking_attendee",
  {
    id: text("id").primaryKey(),
    bookingId: text("booking_id")
      .notNull()
      .references(() => booking.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    timezone: text("timezone"),
    /** Only for somebody the guest brought: opens their own page, where they can take themselves off. */
    token: text("token"),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("booking_attendee_bookingId_email_unique").on(table.bookingId, table.email),
    uniqueIndex("booking_attendee_token_unique").on(table.token),
    check("booking_attendee_email_lowercase_check", sql`${table.email} = lower(${table.email})`),
    index("booking_attendee_bookingId_idx").on(table.bookingId),
  ],
);

export type BookingEmailKind = "confirmed" | "rescheduled" | "place" | "handed" | "cancelled" | "left";
export type BookingEmailAudience = "guest" | "host" | "voter" | "added" | "brought";
export type BookingEmailStatus = "pending" | "accepted" | "failed" | "unknown" | "unconfigured" | "superseded" | "limited";

export const bookingEmail = pgTable(
  "booking_email",
  {
    id: text("id").primaryKey(),
    bookingId: text("booking_id").notNull().references(() => booking.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    kind: text("kind").$type<BookingEmailKind>().notNull(),
    status: text("status").$type<BookingEmailStatus>().notNull(),
    sender: text("sender"),
    audience: text("audience").$type<BookingEmailAudience>().default("guest").notNull(),
    recipient: text("recipient").notNull(),
    subject: text("subject").notNull(),
    message: text("message").notNull(),
    htmlMessage: text("html_message"),
    calendarFile: text("calendar_file"),
    firstAttemptAt: timestamp("first_attempt_at"),
    nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("booking_email_recipient_idx").on(table.bookingId, table.revision, table.recipient)],
);

export const bookingNotificationReservation = pgTable(
  "booking_notification_reservation",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id").notNull(),
    recipient: text("recipient").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (table) => [
    index("booking_notification_host_idx").on(table.hostId, table.expiresAt),
    index("booking_notification_recipient_idx").on(table.recipient, table.expiresAt),
    index("booking_notification_expiry_idx").on(table.expiresAt),
  ],
);

export type BookingReminderStatus = "scheduled" | "cancelled" | "too-soon" | "unconfigured" | "failed" | "limited";
/** From before a meeting could have several reminders. Only versions before that still write it. */
export const bookingReminder = pgTable("booking_reminder", {
  bookingId: text("booking_id").primaryKey().references(() => booking.id, { onDelete: "cascade" }),
  scheduleName: text("schedule_name").notNull(),
  revision: integer("revision").notNull(),
  installedRevision: integer("installed_revision"),
  claimKey: text("claim_key"),
  claimedAt: timestamp("claimed_at"),
  status: text("status").$type<BookingReminderStatus>().notNull(),
  scheduledFor: timestamp("scheduled_for"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ReminderDelivery = "sent" | "refused" | "unknown";
/** One entry in the scheduler for each time before the meeting. Who gets it is decided when it is sent. */
export const meetingReminder = pgTable("meeting_reminder", {
  bookingId: text("booking_id").notNull().references(() => booking.id, { onDelete: "cascade" }),
  minutes: integer("minutes").notNull(),
  scheduleName: text("schedule_name").notNull(),
  revision: integer("revision").notNull(),
  installedRevision: integer("installed_revision"),
  claimKey: text("claim_key"),
  claimedAt: timestamp("claimed_at"),
  /** What it means for the guest. The host may still get one when the guest does not. */
  status: text("status").$type<BookingReminderStatus>().notNull(),
  scheduledFor: timestamp("scheduled_for").notNull(),
  /** What became of it for each person. Without a word from the sender it stays unknown and is never sent again. */
  deliveries: jsonb("deliveries").$type<Record<string, ReminderDelivery>>().default({}).notNull(),
  attempts: integer("attempts").default(0).notNull(),
  /** The next try, for those whose email was clearly refused. */
  retryAt: timestamp("retry_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [primaryKey({ columns: [table.bookingId, table.minutes] })]);

export const googleCalendarConnection = pgTable("google_calendar_connection", {
  hostId: text("host_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  id: text("id").notNull(),
  refreshCipher: text("refresh_cipher").notNull(),
  accessCipher: text("access_cipher").notNull(),
  accessExpiresAt: timestamp("access_expires_at").notNull(),
  needsReconnect: boolean("needs_reconnect").default(false).notNull(),
});

export const googleCalendarRequest = pgTable("google_calendar_request", {
  hostId: text("host_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull().references(() => session.id, { onDelete: "cascade" }),
  stateHash: text("state_hash").notNull(),
  verifierCipher: text("verifier_cipher").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").default(false).notNull(),
});
