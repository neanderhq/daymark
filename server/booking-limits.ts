import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, count, eq, gt, like, lte, sql } from "drizzle-orm";

import { verification } from "./auth-schema";
import type { DbTransaction } from "./db";

// Without an email code anybody can type any address. These limits stop floods, not a normal second booking.
const namespace = "daymark.open-booking:";
const shortMs = 10 * 60_000, dayMs = 24 * 60 * 60_000;
const limits = { address: { short: 5, day: 15 }, sender: { short: 12, day: 60 }, host: { short: 25, day: 150 }, everyone: { short: 100, day: Infinity } };

/** Counts this booking, or answers which limit is full. Without a sender the other limits decide. A booking that fails is rolled back with its count. */
export async function reserveOpenBooking(transaction: DbTransaction, { hostId, email, sender }: { hostId: string; email: string; sender: string | null }) {
  const secret = process.env.DAYMARK_APP_SECRET ?? "";
  // Only keyed hashes are stored, and only for a day.
  const keyed = (value: string) => createHmac("sha256", secret).update(namespace + value).digest("hex");
  const identifier = namespace + createHash("sha256").update(hostId).digest("hex");
  const address = keyed("address:" + email), from = sender ? keyed("sender:" + sender) : "unknown";
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${namespace}, 0))`);
  const now = Date.now(), scope = like(verification.identifier, namespace + "%");
  await transaction.delete(verification).where(and(scope, lte(verification.expiresAt, new Date(now))));
  const recent = gt(verification.expiresAt, new Date(now + dayMs - shortMs));
  const among = (condition: ReturnType<typeof sql> | ReturnType<typeof eq>) => sql<number>`count(*) filter (where ${condition})`.mapWith(Number);
  const byAddress = like(verification.value, address + ":%"), bySender = like(verification.value, "%:" + from), byHost = eq(verification.identifier, identifier);
  const [used] = await transaction.select({
    addressDay: among(byAddress), addressShort: among(and(byAddress, recent)!),
    senderDay: among(bySender), senderShort: among(and(bySender, recent)!),
    hostDay: among(byHost), hostShort: among(and(byHost, recent)!),
    everyoneDay: count(), everyoneShort: among(recent),
  }).from(verification).where(scope);
  const fromSender = sender !== null;
  if (used.addressDay >= limits.address.day || (fromSender && used.senderDay >= limits.sender.day) || used.hostDay >= limits.host.day) return "day" as const;
  if (used.addressShort >= limits.address.short || (fromSender && used.senderShort >= limits.sender.short)
    || used.hostShort >= limits.host.short || used.everyoneShort >= limits.everyone.short) return "short" as const;
  await transaction.insert(verification).values({ id: namespace + randomUUID(), identifier, value: `${address}:${from}`, expiresAt: new Date(now + dayMs) });
  return null;
}

// The words name no reason: they must not tell whether an address was used here before.
export const tooManyBookings = (limit: "short" | "day") => Response.json({
  error: `Too many bookings in a short time. Try again in ${limit === "day" ? "24 hours" : "10 minutes"}, or contact the host.`,
}, { status: 429 });
