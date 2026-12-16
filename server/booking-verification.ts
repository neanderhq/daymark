import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, count, eq, gt, inArray, like, lte, sql } from "drizzle-orm";

import { verification } from "./auth-schema";
import { bookingEmailConfigured, sendBookingVerificationEmail } from "./booking-email";
import { getDb, type DbTransaction } from "./db";

const namespace = "daymark.booking-recipient:";
const windowMs = 10 * 60_000;
const retryBackoffMs = 30_000;
const deploymentSendLimit = 100;
const hostSendLimit = 25;
const recipientSendLimit = 2;
const codePattern = /^[A-Za-z0-9_-]{16}$/;
const retryPrefix = "retry:";

type VerificationResult =
  | { kind: "pending" }
  | { kind: "limited" }
  | { kind: "unavailable" }
  | { kind: "invalid" }
  | { kind: "send"; id: string; email: string; code: string; claim: string; retry: boolean };

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function checkBookingRecipient(
  transaction: DbTransaction,
  hostId: string,
  email: string,
  submittedCode: unknown,
): Promise<VerificationResult | undefined> {
  const secret = process.env.DAYMARK_APP_SECRET;
  if (!secret) return { kind: "unavailable" };
  // Challenge and retry rows share a mailbox prefix so both count toward its send limit.
  const recipientScope = namespace + createHmac("sha256", secret).update(email).digest("hex") + ":";
  const hostDigest = digest(hostId);
  const id = recipientScope + hostDigest;
  const identifier = namespace + hostDigest;
  if (submittedCode !== undefined) {
    if (typeof submittedCode !== "string" || !codePattern.test(submittedCode)) return { kind: "invalid" };
    const hash = digest(submittedCode);
    // Consume the proof in the booking transaction and keep its mail reservation.
    const [used] = await transaction.update(verification).set({ value: "used" }).where(and(
      eq(verification.id, id),
      eq(verification.identifier, identifier),
      inArray(verification.value, ["unknown:" + hash, "accepted:" + hash]),
      gt(verification.expiresAt, sql`clock_timestamp() at time zone 'UTC'`),
    )).returning({ id: verification.id });
    return used ? undefined : { kind: "invalid" };
  }

  if (!bookingEmailConfigured()) return { kind: "unavailable" };
  // All issuers reserve budget before calling SES, including across app instances.
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${namespace}, 0))`);
  const now = new Date();
  const scope = like(verification.identifier, namespace + "%");
  await transaction.delete(verification).where(and(scope, lte(verification.expiresAt, now)));
  const [existing] = await transaction.select().from(verification).where(eq(verification.id, id)).for("update");
  if (existing) {
    if (existing.value === "used") return { kind: "limited" };
    if (existing.value.startsWith("accepted:") || existing.value.startsWith("unknown:")) return { kind: "pending" };
    if (!existing.value.startsWith(retryPrefix) ||
        now.getTime() < Number(existing.value.slice(retryPrefix.length))) return { kind: "unavailable" };
  }

  const [budget] = await transaction.select({
    total: count(),
    hostTotal: sql<number>`count(*) filter (where ${eq(verification.identifier, identifier)})`.mapWith(Number),
    recipientTotal: sql<number>`count(*) filter (where ${like(verification.id, recipientScope + "%")})`.mapWith(Number),
  }).from(verification).where(scope);
  if (budget.total >= deploymentSendLimit || budget.hostTotal >= hostSendLimit ||
      budget.recipientTotal >= recipientSendLimit) return { kind: "limited" };

  // Unknown includes in-flight requests, lost replies, and interrupted workers.
  // SES has no idempotency key, so only an explicit throttle permits a retry.
  const code = randomBytes(12).toString("base64url");
  const claim = "unknown:" + digest(code);
  const expiresAt = new Date(now.getTime() + windowMs);
  if (existing) {
    await transaction.update(verification).set({ value: claim, expiresAt }).where(eq(verification.id, id));
    await transaction.insert(verification).values({
      id: id + ":attempt:" + randomUUID(), identifier, value: "attempt", expiresAt,
    });
  } else {
    await transaction.insert(verification).values({ id, identifier, value: claim, expiresAt });
  }
  return { kind: "send", id, email, code, claim, retry: Boolean(existing) };
}

export async function bookingVerificationResponse(result: VerificationResult) {
  if (result.kind === "invalid") {
    return Response.json({ error: "That email code is incorrect, expired, or already used." }, { status: 422 });
  }
  if (result.kind === "limited") {
    return Response.json({ error: "Too many email code requests. Try again in a few minutes." }, { status: 429 });
  }
  if (result.kind === "send") {
    const outcome = await sendBookingVerificationEmail(result.email, result.code);
    if (outcome !== "unknown") {
      const value = outcome === "accepted" ? "accepted:" + digest(result.code)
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
  return Response.json({ error: "Email verification is temporarily unavailable. Try again later." }, { status: 503 });
}
