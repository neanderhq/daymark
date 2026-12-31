import { and, asc, count, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { randomBytes } from "node:crypto";

import { createBooking } from "./bookings";
import { getDb } from "./db";
import {
  findPollVoteProof,
  findVotingPoll,
  pollVoteCodePattern,
  checkPollVoteCode,
  wrongCodeMessage,
  runPublicPollTransaction,
  usePollVoteProof,
} from "./poll-vote-proof";
import { getPollBallots, maxPollBallots } from "./poll-ballots";
import { invalidEmailMessage, normalizeEmail, normalizeUserName } from "./profile-validation";
import {
  availabilityRule,
  booking,
  eventType,
  poll,
  pollOption,
  pollVote,
  pollVoteOption,
  user,
} from "./schema";
import { normalizePlace } from "./scheduling";
import { bufferedInterval, intervalsOverlap, normalizeAvailabilityRules } from "./slots";
import { isIanaTimezone } from "./timezone";

export const pollNotFoundMessage = "Poll not found.";
export const invalidPollDetailsMessage = "Enter valid poll details.";
export const invalidOptionIdsMessage = "Choose at least one proposed time.";
const pollBallotLimitMessage = "This poll has reached its voting limit.";

export class PollNotFoundError extends Error {
  constructor() {
    super(pollNotFoundMessage);
  }
}

export class PollBookedError extends Error {
  constructor() {
    super("This poll has been booked and cannot be deleted.");
  }
}

type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

export type PollInput = {
  title: string;
  description: string | null;
  location: string | null;
  durationMinutes: number;
  showVotes: boolean;
  options: string[];
};

export type PollVoteInput = {
  name: string;
  email: string;
  optionIds: string[];
  timezone: string | null;
};

const hostPollFields = {
  id: poll.id,
  hostId: poll.hostId,
  title: poll.title,
  description: poll.description,
  durationMinutes: poll.durationMinutes,
  location: poll.location,
  token: poll.token,
  showVotes: poll.showVotes,
  status: poll.status,
  createdAt: poll.createdAt,
  updatedAt: poll.updatedAt,
};

const publicPollFields = {
  id: poll.id,
  title: poll.title,
  description: poll.description,
  durationMinutes: poll.durationMinutes,
  location: poll.location,
  showVotes: poll.showVotes,
  status: poll.status,
};

const bookingFields = {
  id: booking.id,
  startUtc: booking.startUtc,
  endUtc: booking.endUtc,
  status: booking.status,
  confirmationToken: booking.confirmationToken,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validatePollInput(body: unknown): Validated<PollInput> {
  if (!isRecord(body)) return { ok: false, error: invalidPollDetailsMessage };

  const allowedKeys = new Set(["title", "description", "location", "durationMinutes", "showVotes", "options"]);
  if (
    Object.keys(body).some((key) => !allowedKeys.has(key)) ||
    !Object.hasOwn(body, "title") ||
    !Object.hasOwn(body, "durationMinutes") ||
    !Object.hasOwn(body, "showVotes") ||
    !Object.hasOwn(body, "options")
  ) {
    return { ok: false, error: invalidPollDetailsMessage };
  }

  if (typeof body.title !== "string") return { ok: false, error: invalidPollDetailsMessage };
  const title = body.title.trim();
  if (title.length < 1 || title.length > 80) return { ok: false, error: invalidPollDetailsMessage };

  let description: string | null = null;
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== "string") return { ok: false, error: invalidPollDetailsMessage };
    description = body.description.trim();
    if (description.length > 500) return { ok: false, error: invalidPollDetailsMessage };
    if (description.length === 0) description = null;
  }

  const location = normalizePlace(body.location);
  if (location === undefined) return { ok: false, error: invalidPollDetailsMessage };

  if (
    typeof body.durationMinutes !== "number" ||
    !Number.isInteger(body.durationMinutes) ||
    body.durationMinutes < 5 ||
    body.durationMinutes > 480
  ) {
    return { ok: false, error: invalidPollDetailsMessage };
  }
  if (typeof body.showVotes !== "boolean") return { ok: false, error: invalidPollDetailsMessage };
  if (!Array.isArray(body.options) || body.options.length < 2 || body.options.length > 40) {
    return { ok: false, error: invalidPollDetailsMessage };
  }

  const options: { timestamp: number; value: string }[] = [];
  const seen = new Set<string>();
  for (const option of body.options) {
    if (typeof option !== "string") return { ok: false, error: invalidPollDetailsMessage };
    const timestamp = Date.parse(option);
    const canonical = new Date(timestamp).toISOString();
    if (!Number.isFinite(timestamp) || canonical !== option || timestamp <= Date.now()) {
      return { ok: false, error: invalidPollDetailsMessage };
    }
    if (seen.has(option)) return { ok: false, error: invalidPollDetailsMessage };
    seen.add(option);
    options.push({ timestamp, value: option });
  }
  options.sort((left, right) => left.timestamp - right.timestamp);

  return {
    ok: true,
    value: {
      title,
      description,
      location,
      durationMinutes: body.durationMinutes,
      showVotes: body.showVotes,
      options: options.map((option) => option.value),
    },
  };
}

export async function getPollBooking(pollId: string) {
  const [record] = await getDb()
    .select(bookingFields)
    .from(booking)
    .where(eq(booking.pollId, pollId))
    .limit(1);
  return record ?? null;
}

async function getHostPollRecord(hostId: string, pollId: string) {
  const [record] = await getDb()
    .select(hostPollFields)
    .from(poll)
    .where(and(eq(poll.id, pollId), eq(poll.hostId, hostId)))
    .limit(1);
  return record ?? null;
}

export async function createPoll(hostId: string, body: unknown) {
  const validated = validatePollInput(body);
  if (!validated.ok) return validated;

  const created = await getDb().transaction(async (transaction) => {
    const id = crypto.randomUUID();
    const [record] = await transaction
      .insert(poll)
      .values({
        id,
        hostId,
        title: validated.value.title,
        description: validated.value.description,
        location: validated.value.location,
        durationMinutes: validated.value.durationMinutes,
        token: randomBytes(24).toString("base64url"),
        showVotes: validated.value.showVotes,
        status: "open",
      })
      .returning(hostPollFields);
    if (!record) throw new Error(invalidPollDetailsMessage);

    const options = await transaction
      .insert(pollOption)
      .values(
        validated.value.options.map((startUtc) => ({
          id: crypto.randomUUID(),
          pollId: record.id,
          startUtc: new Date(startUtc),
        })),
      )
      .returning({ id: pollOption.id, startUtc: pollOption.startUtc });
    options.sort((left, right) => left.startUtc.getTime() - right.startUtc.getTime());
    return { record, options };
  });

  const bookingRecord = await getPollBooking(created.record.id);
  return {
    ok: true as const,
    value: { ...created.record, options: created.options, booking: bookingRecord },
  };
}

export async function listPolls(hostId: string) {
  return getDb()
    .select({
      ...hostPollFields,
      optionCount: count(pollOption.id),
      voteCount: getDb().$count(pollVote, eq(pollVote.pollId, poll.id)),
    })
    .from(poll)
    .leftJoin(pollOption, eq(pollOption.pollId, poll.id))
    .where(eq(poll.hostId, hostId))
    .groupBy(poll.id)
    .orderBy(desc(poll.createdAt));
}

export async function getHostPoll(hostId: string, pollId: string) {
  const record = await getHostPollRecord(hostId, pollId);
  if (!record) return null;

  const options = await getDb()
    .select({ id: pollOption.id, startUtc: pollOption.startUtc })
    .from(pollOption)
    .where(eq(pollOption.pollId, record.id))
    .orderBy(asc(pollOption.startUtc));
  const bookingRecord = await getPollBooking(record.id);
  return { ...record, options, booking: bookingRecord };
}

export async function setShowVotes(hostId: string, pollId: string, value: boolean) {
  const [updated] = await getDb()
    .update(poll)
    .set({ showVotes: value, updatedAt: new Date() })
    .where(and(eq(poll.id, pollId), eq(poll.hostId, hostId)))
    .returning({ id: poll.id });
  return updated ?? null;
}

export async function deletePoll(hostId: string, pollId: string): Promise<boolean> {
  return getDb().transaction(async (transaction) => {
    const [record] = await transaction
      .select({ id: poll.id })
      .from(poll)
      .where(and(eq(poll.id, pollId), eq(poll.hostId, hostId)))
      .for("update");
    if (!record) throw new PollNotFoundError();

    const [existingBooking] = await transaction
      .select({ id: booking.id })
      .from(booking)
      .where(eq(booking.pollId, record.id))
      .limit(1);
    if (existingBooking) throw new PollBookedError();

    const deleted = await transaction.delete(poll).where(eq(poll.id, record.id)).returning({ id: poll.id });
    return deleted.length > 0;
  });
}

export async function getPublicPoll(token: string) {
  const [record] = await getDb()
    .select(publicPollFields)
    .from(poll)
    .where(eq(poll.token, token))
    .limit(1);
  if (!record) return null;

  const options = await getDb()
    .select({ id: pollOption.id, startUtc: pollOption.startUtc })
    .from(pollOption)
    .where(eq(pollOption.pollId, record.id))
    .orderBy(asc(pollOption.startUtc));
  const { ballots, votesTruncated } = record.showVotes
    ? await getPollBallots(record.id)
    : { ballots: [], votesTruncated: false };
  const optionIdsByVote = await getOptionIdsByVote(ballots.map((vote) => vote.id));
  const votes = ballots.map((vote) => ({
    name: vote.name,
    optionIds: optionIdsByVote.get(vote.id) ?? [],
  }));

  const [bookingRecord] = await getDb()
    .select({ startUtc: booking.startUtc, status: booking.status })
    .from(booking)
    .where(eq(booking.pollId, record.id))
    .limit(1);
  return { ...record, options, votes, votesTruncated, booking: bookingRecord ?? null };
}

async function getOptionIdsByVote(voteIds: string[]) {
  const optionIdsByVote = new Map<string, string[]>(voteIds.map((id) => [id, []]));
  if (voteIds.length === 0) return optionIdsByVote;

  const rows = await getDb()
    .select({ voteId: pollVoteOption.voteId, optionId: pollVoteOption.optionId })
    .from(pollVoteOption)
    .where(inArray(pollVoteOption.voteId, voteIds))
    .orderBy(asc(pollVoteOption.optionId));
  for (const row of rows) optionIdsByVote.get(row.voteId)?.push(row.optionId);
  return optionIdsByVote;
}

export function validateVoteInput(body: unknown): Validated<PollVoteInput> {
  if (!isRecord(body)) return { ok: false, error: invalidPollDetailsMessage };
  const expectedKeys = ["name", "email", "optionIds"];
  // Pages opened before an update do not send the voter's time zone.
  const keys = Object.keys(body).filter((key) => key !== "timezone");
  if (
    keys.length !== expectedKeys.length ||
    expectedKeys.some((key) => !Object.hasOwn(body, key))
  ) {
    return { ok: false, error: invalidPollDetailsMessage };
  }

  const name = normalizeUserName(body.name);
  if (name === null) return { ok: false, error: "Enter your name." };
  const email = normalizeEmail(body.email);
  if (email === null) return { ok: false, error: invalidEmailMessage };
  if (body.timezone !== undefined && !isIanaTimezone(body.timezone)) return { ok: false, error: invalidPollDetailsMessage };
  if (!Array.isArray(body.optionIds) || body.optionIds.length < 1 || body.optionIds.length > 40) {
    return { ok: false, error: invalidPollDetailsMessage };
  }

  const optionIds: string[] = [];
  const seen = new Set<string>();
  for (const optionId of body.optionIds) {
    if (typeof optionId !== "string" || optionId.length === 0 || seen.has(optionId)) {
      return { ok: false, error: invalidPollDetailsMessage };
    }
    seen.add(optionId);
    optionIds.push(optionId);
  }
  return { ok: true, value: { name, email, optionIds, timezone: body.timezone ?? null } };
}

export async function submitPollVote(token: string, body: unknown): Promise<{ status: number; error?: string }> {
  const invalid = { status: 403, error: wrongCodeMessage };
  if (!isRecord(body)) return invalid;
  const { code: typed, ...input } = body;
  const code = typeof typed === "string" ? typed.replace(/\s/g, "") : "";
  if (!pollVoteCodePattern.test(code)) return invalid;
  const validated = validateVoteInput(input);
  if (!validated.ok) return invalid;
  const ballot = validated.value;

  // A wrong code never reaches the poll's own lock. A right one is looked up again
  // after locking the poll, since a concurrent vote may have used it.
  const refused = await checkPollVoteCode(token, ballot.email, code);
  if (refused) return { status: 403, error: refused };

  return runPublicPollTransaction(async (transaction) => {
    const record = await findVotingPoll(transaction, token, true);
    if (!record) return invalid;
    const proof = await findPollVoteProof(transaction, record, ballot.email, code);
    if (!proof) return invalid;
    if (record.status !== "open") return { status: 400, error: "Voting for this poll has closed." };

    const optionRecords = await transaction.select({ id: pollOption.id }).from(pollOption)
      .where(and(eq(pollOption.pollId, record.id), inArray(pollOption.id, ballot.optionIds)));
    if (optionRecords.length !== ballot.optionIds.length) {
      return { status: 400, error: invalidPollDetailsMessage };
    }

    // The code proves the mailbox, so its owner can replace an earlier vote. Each code works once.
    await usePollVoteProof(transaction, proof.id);
    const [existingBallot] = await transaction.select({ id: pollVote.id }).from(pollVote)
      .where(and(eq(pollVote.pollId, record.id), eq(pollVote.email, ballot.email))).limit(1);
    if (!existingBallot) {
      const [ballotAtLimit] = await transaction.select({ email: pollVote.email }).from(pollVote)
        .where(eq(pollVote.pollId, record.id)).orderBy(asc(pollVote.email)).offset(maxPollBallots - 1).limit(1);
      if (ballotAtLimit) return { status: 400, error: pollBallotLimitMessage };
    }
    const voteId = existingBallot?.id ?? crypto.randomUUID();
    if (existingBallot) {
      await transaction.update(pollVote).set({ name: ballot.name, ...(ballot.timezone ? { timezone: ballot.timezone } : {}) })
        .where(eq(pollVote.id, voteId));
      await transaction.delete(pollVoteOption).where(eq(pollVoteOption.voteId, voteId));
    } else {
      await transaction.insert(pollVote).values({
        id: voteId, pollId: record.id, name: ballot.name, email: ballot.email, timezone: ballot.timezone,
      });
    }
    await transaction.insert(pollVoteOption).values(
      ballot.optionIds.map((optionId) => ({ voteId, optionId })),
    );
    if (existingBallot) return { status: 200 };
    return { status: 201 };
  });
}

export async function getPollResults(hostId: string, pollId: string) {
  const record = await getHostPollRecord(hostId, pollId);
  if (!record) return null;

  const options = await getDb()
    .select({ id: pollOption.id, startUtc: pollOption.startUtc })
    .from(pollOption)
    .where(eq(pollOption.pollId, record.id))
    .orderBy(asc(pollOption.startUtc));
  const [ruleRow] = await getDb()
    .select({
      bufferBeforeMinutes: availabilityRule.bufferBeforeMinutes,
      bufferAfterMinutes: availabilityRule.bufferAfterMinutes,
      minimumNoticeHours: availabilityRule.minimumNoticeHours,
      bookingHorizonDays: availabilityRule.bookingHorizonDays,
      startTimeIncrementMinutes: availabilityRule.startTimeIncrementMinutes,
      dailyMeetingLimit: availabilityRule.dailyMeetingLimit,
      weeklyMeetingLimit: availabilityRule.weeklyMeetingLimit,
      monthlyMeetingLimit: availabilityRule.monthlyMeetingLimit,
    })
    .from(availabilityRule)
    .where(eq(availabilityRule.userId, hostId))
    .limit(1);
  const rules = normalizeAvailabilityRules(ruleRow ?? null);
  const activeBookings = await getDb()
    .select({ startUtc: booking.startUtc, endUtc: booking.endUtc })
    .from(booking)
    // The meeting this poll became is not in the way of itself.
    .where(and(eq(booking.hostId, hostId), eq(booking.status, "active"), or(isNull(booking.pollId), ne(booking.pollId, record.id))));
  const { ballots, votesTruncated } = await getPollBallots(record.id);
  const optionIdsByVote = await getOptionIdsByVote(ballots.map((vote) => vote.id));
  const votersByOption = new Map<string, { name: string; email: string }[]>(
    options.map((option) => [option.id, []]),
  );
  for (const { id, name, email } of ballots) {
    for (const optionId of optionIdsByVote.get(id) ?? []) {
      votersByOption.get(optionId)?.push({ name, email });
    }
  }

  const results = options.map((option) => {
    const optionInterval = bufferedInterval(
      option.startUtc,
      new Date(option.startUtc.getTime() + record.durationMinutes * 60_000),
      rules,
    );
    const voters = votersByOption.get(option.id) ?? [];
    return {
      ...option,
      voteCount: voters.length,
      voters,
      conflictsWithBooking: activeBookings.some((existingBooking) =>
        intervalsOverlap(optionInterval, bufferedInterval(existingBooking.startUtc, existingBooking.endUtc, rules)),
      ),
    };
  });
  return { results, votesTruncated };
}

export async function bookPollOption({
  hostId,
  pollId,
  startUtc,
  extraAttendees,
  location,
}: {
  hostId: string;
  pollId: string;
  startUtc: Date;
  extraAttendees?: { name: string; email: string }[];
  /** Left out by pages opened before an update. Then the place of the poll counts. */
  location?: string;
}) {
  const [record] = await getDb()
    .select({
      id: poll.id,
      durationMinutes: poll.durationMinutes,
      status: poll.status,
    })
    .from(poll)
    .where(and(eq(poll.id, pollId), eq(poll.hostId, hostId)))
    .limit(1);
  if (!record || record.status !== "open") throw new PollNotFoundError();

  const [existingBooking] = await getDb()
    .select({ id: booking.id })
    .from(booking)
    .where(eq(booking.pollId, record.id))
    .limit(1);
  if (existingBooking) throw new PollNotFoundError();

  const [option] = await getDb()
    .select({ id: pollOption.id })
    .from(pollOption)
    .where(and(eq(pollOption.pollId, record.id), eq(pollOption.startUtc, startUtc)))
    .limit(1);
  if (!option) throw new PollNotFoundError();

  const [event] = await getDb()
    .select({ id: eventType.id })
    .from(eventType)
    .where(and(eq(eventType.userId, hostId), eq(eventType.isDefault, true)))
    .limit(1);
  const [host] = await getDb()
    .select({ name: user.name, email: user.email, timezone: user.timezone })
    .from(user)
    .where(eq(user.id, hostId))
    .limit(1);
  if (!event || !host || !isIanaTimezone(host.timezone)) {
    throw new Error(invalidPollDetailsMessage);
  }

  const endUtc = new Date(startUtc.getTime() + record.durationMinutes * 60_000);
  return createBooking({
    hostId,
    eventTypeId: event.id,
    startUtc,
    endUtc,
    inviteeName: host.name,
    inviteeEmail: host.email,
    inviteeTimezone: host.timezone,
    answers: [],
    durationMinutes: record.durationMinutes,
    pollId: record.id,
    attendees: extraAttendees,
    location,
  });
}
