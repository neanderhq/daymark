import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { and, count, eq, gt, inArray, like, lte, sql } from "drizzle-orm";

import { verification } from "./auth-schema";
import { bookingEmailConfigured, sendBookingVerificationEmail } from "./booking-email";
import { getDb, type DbTransaction } from "./db";

const namespace = "daymark.booking-recipient:";
const windowMs = 10 * 60_000;
const retryBackoffMs = 30_000;
const deploymentSendLimit = 100;
const hostSendLimit = 25;
// Two bookings in a row, each with one "send again". Host and total limits stay the ceiling.
const recipientSendLimit = 4;
export const codeResendMs = 30_000;
const codePattern = /^\d{6}$/;
// Six digits are only safe with few guesses, so a code closes after this many wrong ones.
const codeTries = 5;
const openValues = (hash: string) => Array.from({ length: codeTries }, (_, tries) => [`unknown:${hash}:${tries}`, `accepted:${hash}:${tries}`]).flat();
const retryPrefix = "retry:";

type VerificationResult =
  | { kind: "pending" }
  | { kind: "limited" }
  | { kind: "wait" }
  | { kind: "unavailable" }
  | { kind: "invalid" }
  | { kind: "locked" }
  | { kind: "send"; id: string; email: string; code: string; claim: string; retry: boolean; hash: string };

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export type BookingRecipientProof = { id: string; identifier: string; hash: string };

function availableProof({ id, identifier, hash }: BookingRecipientProof) {
  return and(
    eq(verification.id, id),
    eq(verification.identifier, identifier),
    inArray(verification.value, openValues(hash)),
    gt(verification.expiresAt, sql`clock_timestamp() at time zone 'UTC'`),
  );
}

export async function prepareBookingRecipient(
  hostId: string,
  email: string,
  submittedCode: unknown,
  resend = false,
): Promise<VerificationResult | { kind: "verified"; proof: BookingRecipientProof }> {
  const secret = process.env.DAYMARK_APP_SECRET;
  if (!secret) return { kind: "unavailable" };
  // Challenge and retry rows share a mailbox prefix so both count toward its send limit.
  const recipientScope = namespace + createHmac("sha256", secret).update(email).digest("hex") + ":";
  const hostDigest = digest(hostId);
  const id = recipientScope + hostDigest;
  const identifier = namespace + hostDigest;
  if (submittedCode !== undefined) {
    const code = typeof submittedCode === "string" ? submittedCode.replace(/\s/g, "") : "";
    if (!codePattern.test(code)) return { kind: "invalid" };
    return checkCode({ id, identifier, hash: codeHash(secret, id, code) });
  }

  if (!bookingEmailConfigured()) return { kind: "unavailable" };
  return getDb().transaction(transaction => reserveBookingProof(transaction, { id, identifier, recipientScope, email, resend, secret }));
}

function codeHash(secret: string, id: string, code: string) {
  return createHmac("sha256", secret).update(id + ":" + code).digest("hex");
}

/** Every wrong code counts, also when many arrive at the same moment. */
function checkCode(proof: BookingRecipientProof): Promise<VerificationResult | { kind: "verified"; proof: BookingRecipientProof }> {
  return getDb().transaction(async transaction => {
    const [current] = await transaction.select({ value: verification.value, expiresAt: verification.expiresAt }).from(verification)
      .where(and(eq(verification.id, proof.id), eq(verification.identifier, proof.identifier))).for("update");
    if (!current || current.expiresAt.getTime() <= Date.now()) return { kind: "invalid" };
    if (current.value === "locked") return { kind: "locked" };
    if (openValues(proof.hash).includes(current.value)) return { kind: "verified", proof };
    const [, state, hash, tries] = current.value.match(/^(unknown|accepted):([0-9a-f]{64}):(\d+)$/) ?? [];
    if (!state) return { kind: "invalid" };
    const locked = Number(tries) + 1 >= codeTries;
    await transaction.update(verification).set({ value: locked ? "locked" : `${state}:${hash}:${Number(tries) + 1}` }).where(eq(verification.id, proof.id));
    return { kind: locked ? "locked" : "invalid" };
  });
}

export async function consumeBookingRecipient(transaction: DbTransaction, proof: BookingRecipientProof) {
  // Keep the reservation and let a failed booking roll back consumption.
  const [used] = await transaction.update(verification).set({ value: "used" })
    .where(availableProof(proof)).returning({ id: verification.id });
  return Boolean(used);
}

async function reserveBookingProof(
  transaction: DbTransaction,
  { id, identifier, recipientScope, email, resend, secret }: { id: string; identifier: string; recipientScope: string; email: string; resend: boolean; secret: string },
): Promise<VerificationResult> {
  // All issuers reserve budget before calling SES, including across app instances.
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${namespace}, 0))`);
  const now = new Date();
  const scope = like(verification.identifier, namespace + "%");
  await transaction.delete(verification).where(and(scope, lte(verification.expiresAt, now)));
  const [existing] = await transaction.select().from(verification).where(eq(verification.id, id)).for("update");
  if (existing) {
    const open = existing.value.startsWith("accepted:") || existing.value.startsWith("unknown:");
    const throttled = existing.value.startsWith(retryPrefix);
    const sentAt = existing.expiresAt.getTime() - windowMs;
    // A used code belongs to a finished booking, so the next booking starts with a new one.
    if (open && !resend) return { kind: "pending" };
    if (throttled && now.getTime() < Number(existing.value.slice(retryPrefix.length))) return { kind: "unavailable" };
    if (existing.value !== "used" && !throttled && now.getTime() < sentAt + codeResendMs) {
      return { kind: open || existing.value === "locked" ? "wait" : "unavailable" };
    }
  }

  const [budget] = await transaction.select({
    total: count(),
    hostTotal: sql<number>`count(*) filter (where ${eq(verification.identifier, identifier)})`.mapWith(Number),
    recipientTotal: sql<number>`count(*) filter (where ${like(verification.id, recipientScope + "%")})`.mapWith(Number),
  }).from(verification).where(scope);
  if (budget.total >= deploymentSendLimit || budget.hostTotal >= hostSendLimit ||
      budget.recipientTotal >= recipientSendLimit) return { kind: "limited" };

  // Unknown includes in-flight requests, lost replies, and interrupted workers.
  // SES has no idempotency key, so nothing is repeated until the guest asks again.
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const hash = codeHash(secret, id, code);
  const claim = `unknown:${hash}:0`;
  const expiresAt = new Date(now.getTime() + windowMs);
  if (existing) {
    await transaction.update(verification).set({ value: claim, expiresAt }).where(eq(verification.id, id));
    await transaction.insert(verification).values({
      id: id + ":attempt:" + randomUUID(), identifier, value: "attempt", expiresAt,
    });
  } else {
    await transaction.insert(verification).values({ id, identifier, value: claim, expiresAt });
  }
  return { kind: "send", id, email, code, claim, hash, retry: Boolean(existing?.value.startsWith(retryPrefix)) };
}

export async function bookingVerificationResponse(result: VerificationResult) {
  if (result.kind === "invalid") {
    return Response.json({ error: "That code is wrong or no longer works. Use the code from the newest email." }, { status: 422 });
  }
  if (result.kind === "locked") {
    return Response.json({ error: "That was one wrong code too many. Choose “Send again” to get a new one." }, { status: 422 });
  }
  if (result.kind === "limited") {
    return Response.json({ error: "We sent several codes to this address already. Check your inbox and spam folder, or try again in 10 minutes." }, { status: 429 });
  }
  if (result.kind === "wait") {
    return Response.json({ error: "We just sent you a code. Wait a moment before asking for another." }, { status: 429 });
  }
  if (result.kind === "send") {
    const outcome = await sendBookingVerificationEmail(result.email, result.code);
    if (outcome !== "unknown") {
      const value = outcome === "accepted" ? `accepted:${result.hash}:0`
        : outcome === "throttled" && !result.retry ? retryPrefix + (Date.now() + retryBackoffMs)
        : "failed";
      await getDb().update(verification).set({ value }).where(and(
        eq(verification.id, result.id), eq(verification.value, result.claim),
      ));
    }
    if (outcome === "accepted" || outcome === "unknown") {
      return Response.json({ verificationRequired: true }, { status: 202 });
    }
  }
  if (result.kind === "pending") return Response.json({ verificationRequired: true }, { status: 202 });
  return Response.json({ error: "We can’t send you a code right now, so this can’t be booked yet. Try again later or contact the host." }, { status: 503 });
}
