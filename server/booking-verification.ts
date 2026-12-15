import { createHash, randomBytes } from "node:crypto";
import { and, count, eq, gt, lte, sql } from "drizzle-orm";

import { bookingEmailConfigured, sendBookingVerificationEmail } from "./booking-email";
import type { DbTransaction } from "./db";
import { verification } from "./schema";

const namespace = "public-booking-recipient";
const lifetimeSeconds = 600;
const maxMessagesPerWindow = 100;
const codePattern = /^[A-Za-z0-9_-]{16}$/;

type PendingVerification =
  | { kind: "verification"; code?: string }
  | { kind: "verification-limited" }
  | { kind: "verification-unavailable" }
  | { kind: "verification-invalid" };

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function recipientId(email: string) {
  return namespace + ":" + digest(email);
}

export async function checkBookingRecipient(
  transaction: DbTransaction,
  email: string,
  submittedCode: unknown,
): Promise<PendingVerification | undefined> {
  const id = recipientId(email);
  if (submittedCode !== undefined) {
    if (typeof submittedCode !== "string" || !codePattern.test(submittedCode)) {
      return { kind: "verification-invalid" };
    }
    // Keep the row after redemption so it still counts toward the mail budget.
    // An unsuccessful booking rolls back redemption with the rest of its write.
    const [used] = await transaction.update(verification).set({ value: "" }).where(and(
      eq(verification.id, id),
      eq(verification.identifier, namespace),
      eq(verification.value, digest(submittedCode)),
      gt(verification.expiresAt, sql`clock_timestamp() at time zone 'UTC'`),
    )).returning({ id: verification.id });
    return used ? undefined : { kind: "verification-invalid" };
  }

  if (!bookingEmailConfigured()) return { kind: "verification-unavailable" };

  // Serialize the budget across hosts and app instances. No provider call runs
  // under this lock. The namespaced rows cannot affect username or auth records.
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtext(${namespace}))`);
  const now = new Date();
  const scope = eq(verification.identifier, namespace);
  await transaction.delete(verification).where(and(scope, lte(verification.expiresAt, now)));
  const [existing] = await transaction.select({ value: verification.value }).from(verification)
    .where(and(scope, eq(verification.id, id))).limit(1);
  if (existing) return { kind: existing.value ? "verification" : "verification-limited" };

  const [{ total }] = await transaction.select({ total: count() }).from(verification).where(scope);
  if (total >= maxMessagesPerWindow) return { kind: "verification-limited" };
  const code = randomBytes(12).toString("base64url");
  await transaction.insert(verification).values({
    id, identifier: namespace, value: digest(code), expiresAt: new Date(now.getTime() + lifetimeSeconds * 1000),
  });
  return { kind: "verification", code };
}

export async function bookingVerificationResponse(result: PendingVerification, email: string) {
  if (result.kind === "verification") {
    if (!result.code || await sendBookingVerificationEmail(email, result.code)) {
      return Response.json({ verificationRequired: true }, { status: 202 });
    }
  }
  if (result.kind === "verification-invalid") {
    return Response.json({ error: "That email code is incorrect, expired, or already used." }, { status: 422 });
  }
  if (result.kind === "verification-limited") {
    return Response.json({ error: "Too many email code requests. Try again in a few minutes." }, { status: 429 });
  }
  return Response.json({ error: "Email verification is temporarily unavailable. Try again later." }, { status: 503 });
}
