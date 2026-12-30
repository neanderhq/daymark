import { createHash } from "node:crypto";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

import { getDb, type DbTransaction } from "./db";
import { isReservedUsername, normalizeSlug } from "./profile-validation";
import { eventType, handedPage, user, verification, workspace } from "./schema";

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

/** Starts from the person's own name, because colleagues and guests see it in every link. */
export async function claimNamedUsername(transaction: DbTransaction, ownerId: string, name: string) {
  const wanted = normalizeSlug(name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-+|-+$/g, ""));
  for (let number = 1; wanted && !isReservedUsername(wanted) && number <= 5; number++) {
    const username = number === 1 ? wanted : `${wanted}-${number}`;
    try {
      await claimUsername(transaction, username, ownerId);
      return username;
    } catch (error) {
      if (!(error instanceof UsernameTakenError)) throw error;
    }
  }
  return claimAvailableUsername(transaction, ownerId);
}

export async function getPublicEvent(username: string, eventSlug: string, executor: Pick<DbTransaction, "select"> = getDb()) {
  // A page keeps the address it was shared with, also when a colleague took it over.
  const [handed] = await executor.select({ hostId: eventType.userId, eventId: eventType.id }).from(handedPage)
    .innerJoin(user, eq(user.id, handedPage.userId)).innerJoin(eventType, eq(eventType.id, handedPage.eventTypeId))
    .where(and(eq(user.username, username), eq(handedPage.slug, eventSlug), isNull(eventType.deletedAt))).limit(1);
  const [result] = await executor.select({
    claimedBy: verification.value,
    host: { id: user.id, name: user.name, username: user.username, timezone: user.timezone, image: user.image },
    workspaceLogo: workspace.logo,
    event: {
      id: eventType.id,
      name: eventType.name,
      description: eventType.description,
      durationMinutes: eventType.durationMinutes,
      location: eventType.location,
      active: eventType.active,
      requireEmailCode: eventType.requireEmailCode,
      bringsOthers: eventType.bringsOthers,
    },
  })
    // Keep a result row for a claim even when the corresponding profile is gone.
    .from(sql`(select 1) as requested`)
    .leftJoin(verification, usernameClaim(username)!)
    .leftJoin(user, handed ? eq(user.id, handed.hostId) : and(eq(user.username, username), eq(user.id, verification.value))!)
    .leftJoin(workspace, eq(workspace.id, user.workspaceId))
    .leftJoin(eventType, and(eq(eventType.userId, user.id), handed ? eq(eventType.id, handed.eventId) : eq(eventType.slug, eventSlug), isNull(eventType.deletedAt))!)
    .limit(1);

  if (result.claimedBy && !result.host) return { kind: "retired" } as const;
  if (isRetiredDemoEvent(username, eventSlug, result.claimedBy)) return { kind: "retired" } as const;
  if (!result.host || !result.event) return { kind: "missing" } as const;
  return { kind: "event", host: { ...result.host, workspaceLogo: result.workspaceLogo }, event: result.event } as const;
}
