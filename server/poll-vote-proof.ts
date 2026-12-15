import { and, count, eq, gt, gte, inArray, like, lte, sql } from "drizzle-orm";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

import { verification } from "./auth-schema";
import { bookingEmailConfigured } from "./booking-email";
import { getDb, type DbTransaction } from "./db";
import { normalizeEmail, invalidEmailMessage } from "./profile-validation";
import { providerEndpoint } from "./provider-endpoints";
import { poll } from "./schema";

export const invalidVoteCodeMessage = "Enter a valid confirmation code from your email.";
export const pollVoteCodePattern = /^[A-Za-z0-9_-]{22}$/;
const namespace = "daymark.poll-vote:";
const codeLifetime = 15 * 60_000;
const recipientCooldown = 2 * 60_000;
const hostSendLimit = 100;
// Leave room for other polls when this poll reaches its allowance.
const pollSendLimit = 80;

type PollScope = { hostId: string; id: string };
type CodeResponse = { status: number; error?: string };

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function hostSendScope(hostId: string) {
  return namespace + digest(hostId) + ":";
}

function pollSendScope(record: PollScope) {
  return hostSendScope(record.hostId) + digest(record.id) + ":";
}

function recipientIdentifier(record: PollScope, scope: string, email: string, secret: string) {
  const recipient = createHmac("sha256", secret).update(JSON.stringify([record.id, email])).digest("hex");
  return scope + recipient;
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
        Subject: { Data: "Confirm your Daymark poll vote", Charset: "UTF-8" },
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
    return { status: 503, error: "Voting email is currently unavailable. Try again later." };
  }

  const code = randomBytes(16).toString("base64url");
  const result = await getDb().transaction(async (transaction) => {
    const [record] = await transaction.select({ id: poll.id, hostId: poll.hostId, status: poll.status })
      .from(poll).where(eq(poll.token, token)).for("update");
    if (!record) return { status: 404, error: "Poll not found." };
    if (record.status !== "open") return { status: 400, error: "Voting for this poll has closed." };

    const hostScope = hostSendScope(record.hostId);
    const pollScope = pollSendScope(record);
    // Serialize allowance checks and reservations across all polls for this host.
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${hostScope}, 0))`);
    const now = new Date();
    const identifier = recipientIdentifier(record, pollScope, email, secret);
    const [recent] = await transaction.select({ id: verification.id }).from(verification)
      .where(and(eq(verification.identifier, identifier),
        gte(verification.createdAt, new Date(now.getTime() - recipientCooldown)))).limit(1);
    if (recent) return { status: 202, send: false };

    const [active] = await transaction.select({
      hostTotal: count(),
      pollTotal: sql<number>`count(*) filter (where ${like(verification.identifier, pollScope + "%")})`.mapWith(Number),
    }).from(verification)
      .where(and(like(verification.identifier, hostScope + "%"), gt(verification.expiresAt, now)));
    if (active.hostTotal >= hostSendLimit || active.pollTotal >= pollSendLimit) return { status: 202, send: false };

    const expired = transaction.select({ id: verification.id }).from(verification)
      .where(and(like(verification.identifier, namespace + "%"), lte(verification.expiresAt, now)))
      .limit(hostSendLimit).for("update", { skipLocked: true });
    await transaction.delete(verification).where(inArray(verification.id, expired));
    await transaction.insert(verification).values({
      id: namespace + digest(code), identifier, value: "pending",
      createdAt: now, expiresAt: new Date(now.getTime() + codeLifetime),
    });
    return { status: 202, send: true };
  });

  if (result.send) await sendPollVoteCode(email, code);
  return result;
}

export async function findPollVoteProof(transaction: DbTransaction, record: PollScope, email: string, code: string) {
  const secret = process.env.DAYMARK_APP_SECRET;
  if (!secret) return undefined;
  const [proof] = await transaction.select({ id: verification.id }).from(verification)
    .where(and(eq(verification.id, namespace + digest(code)),
      eq(verification.identifier, recipientIdentifier(record, pollSendScope(record), email, secret)),
      eq(verification.value, "pending"),
      gt(verification.expiresAt, new Date()))).for("update");
  return proof;
}

export async function usePollVoteProof(transaction: DbTransaction, id: string) {
  // Consumed proofs remain in the rolling send budget until they expire.
  await transaction.update(verification).set({ value: "used" }).where(eq(verification.id, id));
}
