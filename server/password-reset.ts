import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, count, eq, gt, like, lte, sql } from "drizzle-orm";

import { emailHtml, emailText } from "../lambda/email-layout.mjs";
import { tenantAuth } from "./auth";
import { verification } from "./auth-schema";
import { bookingEmailConfigured, sendSecurityEmail } from "./booking-email";
import { getDb } from "./db";

const namespace = "daymark.password-reset:";
const lifetimeMs = 30 * 60_000;
const cooldownMs = 60_000;
const windowMs = 60 * 60_000;
const mailboxLimit = 5;
const appLimit = 200;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const minimumPasswordLength = 8;
export const maximumPasswordLength = 128;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const tokenId = (token: string) => namespace + "token:" + digest(token);
const missingAccount = (error: unknown) => (error as { code?: string } | null)?.code === "auth/user-not-found";

export function passwordResetAvailable() {
  return bookingEmailConfigured() && Boolean(process.env.DAYMARK_APP_SECRET);
}

/** Never tells the caller whether an account exists. */
export async function requestPasswordReset(email: string) {
  const mailbox = namespace + createHmac("sha256", process.env.DAYMARK_APP_SECRET!).update(email).digest("hex");
  const reserved = await getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${namespace}, 0))`);
    const now = new Date();
    const requests = like(verification.id, namespace + "request:%");
    await transaction.delete(verification).where(and(like(verification.id, namespace + "%"), lte(verification.expiresAt, now)));
    const [usage] = await transaction.select({
      total: count(),
      mailbox: sql<number>`count(*) filter (where ${eq(verification.identifier, mailbox)})`.mapWith(Number),
      recent: sql<number>`count(*) filter (where ${and(eq(verification.identifier, mailbox), gt(verification.createdAt, new Date(now.getTime() - cooldownMs)))})`.mapWith(Number),
    }).from(verification).where(requests);
    if (usage.total >= appLimit || usage.mailbox >= mailboxLimit || usage.recent) return false;
    await transaction.insert(verification).values({
      id: namespace + "request:" + randomUUID(), identifier: mailbox, value: "request",
      createdAt: now, expiresAt: new Date(now.getTime() + windowMs),
    });
    return true;
  });
  if (!reserved) return;

  let account;
  try { account = await tenantAuth().getUserByEmail(email); }
  catch (error) { if (missingAccount(error)) return; throw error; }
  if (account.disabled) return;

  const token = randomBytes(32).toString("base64url");
  await getDb().insert(verification).values({
    id: tokenId(token), identifier: mailbox, value: JSON.stringify({ uid: account.uid, email }),
    expiresAt: new Date(Date.now() + lifetimeMs),
  });
  // The fragment keeps the token out of server logs and referrers.
  const url = new URL("/reset-password#token=" + token, process.env.DAYMARK_APP_URL).href;
  const message = {
    heading: "Choose a new password", title: "Somebody asked to reset the password for this email address.", rows: [],
    note: "The link works once, for 30 minutes. If this was not you, ignore this email. Your password stays as it is.",
    action: { label: "Choose a new password", url },
  };
  const outcome = await sendSecurityEmail(email, "Choose a new password for Neander Meeting Booking", {
    text: emailText(message), html: emailHtml(message),
  });
  if (outcome !== "accepted") console.error("Password reset email was not accepted", { outcome });
}

export async function resetPassword(token: unknown, password: string): Promise<{ email: string } | null> {
  if (typeof token !== "string" || !tokenPattern.test(token)) return null;
  // Taking the row first lets a link work only once, also when it is pressed twice.
  const [link] = await getDb().delete(verification)
    .where(and(eq(verification.id, tokenId(token)), gt(verification.expiresAt, new Date()))).returning();
  if (!link) return null;
  const { uid, email } = JSON.parse(link.value) as { uid: string; email: string };
  try {
    const account = await tenantAuth().getUser(uid);
    if (account.disabled || account.email?.toLowerCase() !== email) return null;
    // The link reached this mailbox, so it also proves the address.
    await tenantAuth().updateUser(uid, { password, emailVerified: true });
    // Signs out every other device.
    await tenantAuth().revokeRefreshTokens(uid);
  } catch (error) {
    if (missingAccount(error)) return null;
    await getDb().insert(verification).values(link).onConflictDoNothing();
    throw error;
  }
  await getDb().delete(verification).where(and(eq(verification.identifier, link.identifier), like(verification.id, namespace + "token:%")));
  return { email };
}
