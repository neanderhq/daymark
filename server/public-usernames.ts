import { createHash } from "node:crypto";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

import { getDb, type DbTransaction } from "./db";
import { eventType, user, verification } from "./schema";

const claimNamespace = "public-username";
export const retiredUsernameMessage = "This booking link has been retired. Contact the host for a new one.";

export class UsernameTakenError extends Error {}

export function isRetiredDemoEvent(username: string | null, eventSlug: string, ownerId: string | null) {
  return username === "maya-chen" && eventSlug === "discovery-call" && ownerId !== "template-calendly-maya";
}

function usernameClaim(username: string) {
  return and(eq(verification.id, `${claimNamespace}:${username}`), eq(verification.identifier, claimNamespace));
}

export async function claimUsername(transaction: DbTransaction, username: string, ownerId: string) {
  // Existing profiles can predate the claim, so their current names also count.
  const [otherOwner] = await transaction.select({ id: user.id }).from(user)
    .where(and(eq(user.username, username), ne(user.id, ownerId))).limit(1);
  if (otherOwner) throw new UsernameTakenError();

  // Native auth does not use the legacy verification table. The namespaced
  // primary key reserves the name permanently, even after a profile is removed.
  const [inserted] = await transaction.insert(verification).values({
    id: `${claimNamespace}:${username}`,
    identifier: claimNamespace,
    value: ownerId,
    expiresAt: sql`'infinity'::timestamp`,
    updatedAt: new Date(),
  }).onConflictDoNothing({ target: verification.id }).returning({ id: verification.id });
  if (inserted) return;

  const [claim] = await transaction.select({ ownerId: verification.value }).from(verification)
    .where(usernameClaim(username));
  if (claim?.ownerId !== ownerId) throw new UsernameTakenError();
}

/** The old name stays reserved for the same host, so nobody else can take over links that were shared. */
export async function changeUsername(transaction: DbTransaction, hostId: string, from: string | null, to: string) {
  if (from) {
    try {
      await claimUsername(transaction, from, hostId);
    } catch (error) {
      if (!(error instanceof UsernameTakenError)) throw error;
    }
  }
  await claimUsername(transaction, to, hostId);
  await transaction.update(user).set({ username: to, updatedAt: new Date() }).where(eq(user.id, hostId));
}

export async function claimAvailableUsername(transaction: DbTransaction, ownerId: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const input = attempt === 0 ? ownerId : JSON.stringify([ownerId, attempt]);
    const username = "host-" + createHash("sha256").update(input).digest("hex").slice(0, 12);
    try {
      await claimUsername(transaction, username, ownerId);
      return username;
    } catch (error) {
      if (!(error instanceof UsernameTakenError)) throw error;
    }
  }
  throw new UsernameTakenError();
}

export async function getPublicEvent(username: string, eventSlug: string, executor: Pick<DbTransaction, "select"> = getDb()) {
  const [result] = await executor.select({
    claimedBy: verification.value,
    host: { id: user.id, name: user.name, timezone: user.timezone, image: user.image, workspaceLogo: user.workspaceLogo },
    event: {
      id: eventType.id,
      name: eventType.name,
      description: eventType.description,
      durationMinutes: eventType.durationMinutes,
      location: eventType.location,
      active: eventType.active,
      requireEmailCode: eventType.requireEmailCode,
    },
  })
    // Keep a result row for a claim even when the corresponding profile is gone.
    .from(sql`(select 1) as requested`)
    .leftJoin(verification, usernameClaim(username)!)
    .leftJoin(user, and(eq(user.username, username), eq(user.id, verification.value))!)
    .leftJoin(eventType, and(eq(eventType.userId, user.id), eq(eventType.slug, eventSlug), isNull(eventType.deletedAt))!)
    .limit(1);

  if (result.claimedBy && !result.host) return { kind: "retired" } as const;
  if (isRetiredDemoEvent(username, eventSlug, result.claimedBy)) return { kind: "retired" } as const;
  if (!result.host || !result.event) return { kind: "missing" } as const;
  return { kind: "event", host: result.host, event: result.event } as const;
}
