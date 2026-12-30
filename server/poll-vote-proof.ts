import { and, count, eq, gt, gte, inArray, like, lte, sql } from "drizzle-orm";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

import { verification } from "./auth-schema";
import { bookingEmailConfigured } from "./booking-email";
import { getDb, type DbTransaction } from "./db";
import { normalizeEmail, invalidEmailMessage } from "./profile-validation";
import { providerEndpoint } from "./provider-endpoints";
import { poll } from "./schema";

export const invalidVoteCodeMessage = "That code is wrong or no longer works. Use the code from the newest email.";
export const pollVoteCodePattern = /^[A-Za-z0-9_-]{22}$/;
const namespace = "daymark.poll-vote:";
const codeLifetime = 15 * 60_000;
const recipientCooldown = 2 * 60_000;
const hostSendLimit = 100;
// Leave room for other polls when this poll reaches its allowance.
const pollSendLimit = 80;
const deploymentSendLimit = 300;
const destinationSendLimit = 2;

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

function recipientIdentifiers(record: PollScope, scope: string, email: string, secret: string) {
  const recipient = createHmac("sha256", secret).update(JSON.stringify([record.id, email])).digest("hex");
  const destination = createHmac("sha256", secret).update(namespace + email).digest("hex");
  const destinationSuffix = ":to:" + destination;
  const legacy = scope + recipient;
  return { current: legacy + destinationSuffix, legacy, destinationSuffix };
}

async function sendPollVoteCode(email: string, code: string) {
  const endpoint = providerEndpoint("", "/ses");
  const client = new SESv2Client({ region: process.env.AWS_REGION, maxAttempts: 1, ...(endpoint ? { endpoint } : {}) });
  try {
    await client.send(new SendEmailCommand({
      FromEmailAddress: process.env.NEANDER_EMAIL_FROM,
      ConfigurationSetName: process.env.AWS_SES_CONFIGURATION_SET,
      Destination: { ToAddresses: [email] },
      Content: { Simple: {
        Subject: { Data: "Confirm your Neander Meeting Booking poll vote", Charset: "UTF-8" },
        Body: { Text: {
          Data: `Enter this code on the poll page to record your vote:\n\n${code}\n\nThe code expires in 15 minutes. If you did not request it, ignore this email.`,
          Charset: "UTF-8",
        } },
      } },
    }), { abortSignal: AbortSignal.timeout(10_000) });
  } catch {
    // An uncertain SES response still counts against the send budget.
  } finally {
    client.destroy();
  }
}

export async function requestPollVoteCode(token: string, body: Record<string, unknown> | null): Promise<CodeResponse> {
  const email = body && Object.keys(body).length === 1 ? normalizeEmail(body.email) : null;
  if (email === null) return { status: 400, error: invalidEmailMessage };
  const secret = process.env.DAYMARK_APP_SECRET;
  if (!bookingEmailConfigured() || !secret) {
    return { status: 503, error: "We can’t send you a code right now, so you can’t vote yet. Try again later." };
  }

  const code = randomBytes(16).toString("base64url");
  const result = await runPublicPollTransaction(async (transaction) => {
    const record = await findVotingPoll(transaction, token, true);
    if (!record) return { status: 404, error: "Poll not found." };
    if (record.status !== "open") return { status: 400, error: "Voting for this poll has closed." };

    const hostScope = hostSendScope(record.hostId);
    const pollScope = pollSendScope(record);
    // Serialize poll mail reservations across app instances. SES runs after commit.
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${namespace}, 0))`);
    const now = new Date();
    const identifiers = recipientIdentifiers(record, pollScope, email, secret);
    const [recent] = await transaction.select({ id: verification.id }).from(verification)
      .where(and(inArray(verification.identifier, [identifiers.current, identifiers.legacy]),
        // A used code cannot be entered again, so somebody changing their vote needs a new one.
        eq(verification.value, "pending"),
        gte(verification.createdAt, new Date(now.getTime() - recipientCooldown)))).limit(1);
    if (recent) return { status: 202, send: false };

    const [active] = await transaction.select({
      deploymentTotal: count(),
      hostTotal: sql<number>`count(*) filter (where ${like(verification.identifier, hostScope + "%")})`.mapWith(Number),
      pollTotal: sql<number>`count(*) filter (where ${like(verification.identifier, pollScope + "%")})`.mapWith(Number),
      destinationTotal: sql<number>`count(*) filter (where ${like(verification.identifier, "%" + identifiers.destinationSuffix)})`.mapWith(Number),
    }).from(verification)
      .where(and(like(verification.identifier, namespace + "%"), gt(verification.expiresAt, now)));
    if (active.deploymentTotal >= deploymentSendLimit || active.destinationTotal >= destinationSendLimit ||
        active.hostTotal >= hostSendLimit || active.pollTotal >= pollSendLimit) return { status: 202, send: false };

    const expired = transaction.select({ id: verification.id }).from(verification)
      .where(and(like(verification.identifier, namespace + "%"), lte(verification.expiresAt, now)))
      .limit(hostSendLimit).for("update", { skipLocked: true });
    await transaction.delete(verification).where(inArray(verification.id, expired));
    await transaction.insert(verification).values({
      id: namespace + digest(code), identifier: identifiers.current, value: "pending",
      createdAt: now, expiresAt: new Date(now.getTime() + codeLifetime),
    });
    return { status: 202, send: true };
  });

  if ("send" in result && result.send) await sendPollVoteCode(email, code);
  return result;
}

export async function findPollVoteProof(transaction: DbTransaction, record: PollScope, email: string, code: string, lock: boolean) {
  const secret = process.env.DAYMARK_APP_SECRET;
  if (!secret) return undefined;
  const identifiers = recipientIdentifiers(record, pollSendScope(record), email, secret);
  // Pre-upgrade proofs retain their original poll and mailbox binding until expiry.
  const query = transaction.select({ id: verification.id }).from(verification)
    .where(and(eq(verification.id, namespace + digest(code)),
      inArray(verification.identifier, [identifiers.current, identifiers.legacy]),
      eq(verification.value, "pending"),
      gt(verification.expiresAt, new Date())));
  const [proof] = await (lock ? query.for("update") : query);
  return proof;
}

export async function usePollVoteProof(transaction: DbTransaction, id: string) {
  // Consumed proofs remain in the rolling send budget until they expire.
  await transaction.update(verification).set({ value: "used" }).where(eq(verification.id, id));
}
