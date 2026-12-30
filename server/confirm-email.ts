import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { emailHtml, emailText } from "../lambda/email-layout.mjs";
import { tenantAuth } from "./auth";
import { bookingEmailConfigured, sendSecurityEmail } from "./booking-email";
import { getDb } from "./db";
import { mayEmail } from "./invitations";
import { user } from "./schema";

const dayMs = 24 * 60 * 60_000;
const sign = (id: string, email: string, until: number) => createHmac("sha256", process.env.DAYMARK_APP_SECRET!).update(JSON.stringify(["daymark.confirm-email", id, email, until])).digest("base64url");

/** Somebody who joined with a copied link gets this one email, and no other until they opened the link in it. */
export async function sendConfirmation(person: { id: string; email: string }): Promise<"sent" | "unavailable" | "limited"> {
  if (!bookingEmailConfigured()) return "unavailable";
  if (!await mayEmail(person.id, 5)) return "limited";
  const until = Date.now() + dayMs;
  const url = new URL(`/confirm-email#token=${Buffer.from(person.id).toString("base64url")}.${until}.${sign(person.id, person.email, until)}`, process.env.DAYMARK_APP_URL).href;
  const message = {
    heading: "Confirm your email address", title: "Then you get emails about your meetings.", rows: [],
    note: "The link works for one day. If you don’t know this app, ignore this email.", action: { label: "Confirm my address", url },
  };
  return await sendSecurityEmail(person.email, "Confirm your email address for Neander Meeting Booking", { text: emailText(message), html: emailHtml(message) }) === "accepted" ? "sent" : "unavailable";
}

export async function confirmEmail(token: unknown) {
  const [key, end, given] = typeof token === "string" ? token.split(".") : [];
  const until = Number(end);
  if (!key || !given || !(until > Date.now())) return false;
  const id = Buffer.from(key, "base64url").toString("utf8");
  const [person] = await getDb().select({ email: user.email, unconfirmed: user.emailUnconfirmed }).from(user).where(eq(user.id, id)).limit(1);
  if (!person) return false;
  const right = Buffer.from(sign(id, person.email, until)), sent = Buffer.from(given);
  if (right.length !== sent.length || !timingSafeEqual(right, sent)) return false;
  if (person.unconfirmed) {
    await tenantAuth().updateUser(id, { emailVerified: true });
    await getDb().update(user).set({ emailUnconfirmed: false, emailVerified: true }).where(and(eq(user.id, id), eq(user.email, person.email)));
  }
  return true;
}
