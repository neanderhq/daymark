import { and, count, desc, eq, gt, inArray, like, lte, ne, sql } from "drizzle-orm";
import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";

import { emailHtml } from "../lambda/email-layout.mjs";
import { verification } from "./auth-schema";
import { bookingEmailConfigured, sendSecurityEmail } from "./booking-email";
import { getDb, type DbTransaction } from "./db";
import { normalizeEmail, invalidEmailMessage } from "./profile-validation";
import { poll } from "./schema";

export const wrongCodeMessage = "That code is wrong or no longer works. Use the code from the newest email.";
const closedCodeMessage = "That was one wrong code too many. Choose “Send again” to get a new one.";
export const pollVoteCodePattern = /^\d{6}$/;
// Six digits are only safe with few guesses, so a code closes after this many wrong ones.
const codeTries = 5;
const namespace = "daymark.poll-vote:";
const codeLifetime = 15 * 60_000;
const recipientCooldown = 30_000;
const hostSendLimit = 100;
// Leave room for other polls when this poll reaches its allowance.
const pollSendLimit = 80;
const deploymentSendLimit = 300;
const destinationSendLimit = 4;

type PollScope = { hostId: string; id: string };
type CodeResponse = { status: number; error?: string };

function isLockUnavailable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "55P03") return true;
  return "cause" in error && isLockUnavailable(error.cause);
}

export async function runPublicPollTransaction<T>(work: (transaction: DbTransaction) => Promise<T>) {
  try {
    return await getDb().transaction(work);
  } catch (error) {
    // Translate lock contention after the transaction has rolled back.
    if (!isLockUnavailable(error)) throw error;
    return { status: 503, error: "This poll is busy. Try again in a moment." };
  }
}

export async function findVotingPoll(transaction: DbTransaction, token: string, lock: boolean) {
  const query = transaction.select({ id: poll.id, hostId: poll.hostId, status: poll.status })
    .from(poll).where(eq(poll.token, token));
  // Host finalization may hold this row during a calendar provider call.
  const [record] = await (lock ? query.for("update", { noWait: true }) : query);
  return record;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function hostSendScope(hostId: string) {
  return namespace + digest(hostId) + ":";
}

function pollSendScope(record: PollScope) {
  return hostSendScope(record.hostId) + digest(record.id) + ":";
}

function recipientIdentifier(record: PollScope, email: string, secret: string) {
  const recipient = createHmac("sha256", secret).update(JSON.stringify([record.id, email])).digest("hex");
  const destinationSuffix = ":to:" + createHmac("sha256", secret).update(namespace + email).digest("hex");
  return { identifier: pollSendScope(record) + recipient + destinationSuffix, destinationSuffix };
}

// A code that can still be entered: "open", the wrong tries so far, and what it must match.
const openCode = like(verification.value, "open:%");
const codeHash = (secret: string, identifier: string, code: string) => createHmac("sha256", secret).update(identifier + ":" + code).digest("hex");

function sendPollVoteCode(email: string, code: string) {
  const title = "Enter it on the poll page within 15 minutes. Then your vote counts.";
  const note = "If you did not ask for this code, you can ignore this email.";
  return sendSecurityEmail(email, "Confirm your Neander Meeting Booking poll vote", {
    text: ["Neander Meeting Booking poll code: " + code, title, note].join("\n"),
    html: emailHtml({ heading: "Your poll code", title, code, rows: [], note, action: null }),
  });
}

export async function requestPollVoteCode(token: string, body: Record<string, unknown> | null): Promise<CodeResponse> {
  const email = body && Object.keys(body).length === 1 ? normalizeEmail(body.email) : null;
  if (email === null) return { status: 400, error: invalidEmailMessage };
  const secret = process.env.DAYMARK_APP_SECRET;
  if (!bookingEmailConfigured() || !secret) {
    return { status: 503, error: "We can’t send you a code right now, so you can’t vote yet. Try again later." };
  }

  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const result = await runPublicPollTransaction(async (transaction) => {
    const record = await findVotingPoll(transaction, token, true);
    if (!record) return { status: 404, error: "Poll not found." };
    if (record.status !== "open") return { status: 400, error: "Voting for this poll has closed." };

    const hostScope = hostSendScope(record.hostId);
    const pollScope = pollSendScope(record);
    // Serialize poll mail reservations across app instances. SES runs after commit.
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${namespace}, 0))`);
    const now = new Date();
    const { identifier, destinationSuffix } = recipientIdentifier(record, email, secret);
    const [newest] = await transaction.select({ createdAt: verification.createdAt }).from(verification)
      // A used code cannot be entered again, so somebody changing their vote needs a new one.
      .where(and(eq(verification.identifier, identifier), ne(verification.value, "used")))
      .orderBy(desc(verification.createdAt)).limit(1);
    if (newest && newest.createdAt.getTime() > now.getTime() - recipientCooldown) {
      return { status: 429, error: "We just sent you a code. Wait a moment before asking for another." };
    }

    const [active] = await transaction.select({
      deploymentTotal: count(),
      hostTotal: sql<number>`count(*) filter (where ${like(verification.identifier, hostScope + "%")})`.mapWith(Number),
      pollTotal: sql<number>`count(*) filter (where ${like(verification.identifier, pollScope + "%")})`.mapWith(Number),
      destinationTotal: sql<number>`count(*) filter (where ${like(verification.identifier, "%" + destinationSuffix)})`.mapWith(Number),
    }).from(verification)
      .where(and(like(verification.identifier, namespace + "%"), gt(verification.expiresAt, now)));
    if (active.destinationTotal >= destinationSendLimit) {
      return { status: 429, error: "We sent several codes to this address already. Check your inbox and spam folder, or try again in 15 minutes." };
    }
    if (active.deploymentTotal >= deploymentSendLimit || active.hostTotal >= hostSendLimit || active.pollTotal >= pollSendLimit) {
      return { status: 429, error: "Too many people are voting right now. Try again in 15 minutes." };
    }

    const expired = transaction.select({ id: verification.id }).from(verification)
      .where(and(like(verification.identifier, namespace + "%"), lte(verification.expiresAt, now)))
      .limit(hostSendLimit).for("update", { skipLocked: true });
    await transaction.delete(verification).where(inArray(verification.id, expired));
    // Only the newest code works. The earlier ones still count toward the limits.
    await transaction.update(verification).set({ value: "replaced" }).where(and(eq(verification.identifier, identifier), openCode));
    await transaction.insert(verification).values({
      id: namespace + randomUUID(), identifier, value: `open:0:${codeHash(secret, identifier, code)}`,
      createdAt: now, expiresAt: new Date(now.getTime() + codeLifetime),
    });
    return { status: 202, send: true };
  });

  if (!("send" in result)) return result;
  const outcome = await sendPollVoteCode(email, code);
  // An uncertain answer may still arrive, and it counts against the limits.
  return outcome === "accepted" || outcome === "unknown" ? { status: 202 }
    : { status: 503, error: "We can’t send you a code right now, so you can’t vote yet. Try again later." };
}

async function newestCode(transaction: DbTransaction, record: PollScope, email: string, secret: string) {
  const { identifier } = recipientIdentifier(record, email, secret);
  const [row] = await transaction.select({ id: verification.id, value: verification.value }).from(verification)
    .where(and(eq(verification.identifier, identifier), openCode, gt(verification.expiresAt, new Date()))).for("update");
  if (!row) return;
  const [, tries, hash] = row.value.split(":");
  return { id: row.id, tries: Number(tries), hash, matches: (code: string) => codeHash(secret, identifier, code) === hash };
}

/** What is wrong with this code, if anything. Every wrong one counts, also when many arrive at the same moment. */
export function checkPollVoteCode(token: string, email: string, code: string): Promise<string | undefined> {
  return getDb().transaction(async (transaction) => {
    const secret = process.env.DAYMARK_APP_SECRET;
    const record = secret && await findVotingPoll(transaction, token, false);
    if (!record) return wrongCodeMessage;
    const newest = await newestCode(transaction, record, email, secret);
    if (!newest) return wrongCodeMessage;
    if (newest.matches(code)) return;
    const closed = newest.tries + 1 >= codeTries;
    await transaction.update(verification).set({ value: closed ? "closed" : `open:${newest.tries + 1}:${newest.hash}` }).where(eq(verification.id, newest.id));
    return closed ? closedCodeMessage : wrongCodeMessage;
  });
}

export async function findPollVoteProof(transaction: DbTransaction, record: PollScope, email: string, code: string) {
  const secret = process.env.DAYMARK_APP_SECRET;
  const newest = secret && await newestCode(transaction, record, email, secret);
  return newest && newest.matches(code) ? { id: newest.id } : undefined;
}

export async function usePollVoteProof(transaction: DbTransaction, id: string) {
  // Consumed proofs remain in the rolling send budget until they expire.
  await transaction.update(verification).set({ value: "used" }).where(eq(verification.id, id));
}
