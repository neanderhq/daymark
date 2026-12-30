import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { NextResponse } from "next/server";
import { and, count, desc, eq, gt, gte, inArray, like, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { authConfiguration, sessionCookie, sessionCookieName, sessionId, tenantAuth } from "../../../../server/auth";
import { getDb, type DbTransaction } from "../../../../server/db";
import { session as sessions, user, verification } from "../../../../server/auth-schema";
import { InvitationError, join, readInvitation } from "../../../../server/invitations";
import { normalizeUserName } from "../../../../server/profile-validation";
import { claimUsername, UsernameTakenError } from "../../../../server/public-usernames";
import { isIanaTimezone } from "../../../../server/timezone";

const expiresIn = 5 * 24 * 60 * 60 * 1000;
const issuanceWindow = 5 * 60 * 1000;
const issuanceLimit = 10;
const issuancePrefix = "daymark.session-issuance:";
const recoveryPrefix = issuancePrefix + "recovery:";
const confirmationPrefix = issuancePrefix + "confirmation:";
const browserLeasePrefix = issuancePrefix + "browser-lease:";
const successorPrefix = issuancePrefix + "successor:";
const logoutBoundaryPrefix = issuancePrefix + "logout-boundary:";
const prunedPrefix = issuancePrefix + "pruned:";
const logoutPrefix = issuancePrefix + "logout:";
const issuanceCleanupLimit = 100;
const activeLeaseLimit = 5;
const exchangeBusy = Symbol("exchange busy");
const exchangeDelays = [25, 50, 75, 100, 150, 200, 250];
const randomId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function retryExchange<T>(attempt: () => Promise<T | typeof exchangeBusy>) {
  let result = await attempt();
  for (const wait of exchangeDelays) {
    if (result !== exchangeBusy) break;
    await delay(wait);
    result = await attempt();
  }
  return result;
}

async function tryIssuanceLock(transaction: DbTransaction, identifier: string) {
  const { rows: [lock] } = await transaction.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${identifier}, 0)) as acquired`);
  return lock.acquired;
}

function replacementCookie(previousCookie: string, nonce: string) {
  return createHmac("sha256", nonce).update(previousCookie).digest("base64url");
}

function successorKey(tenantId: string, id: string) {
  return successorPrefix + JSON.stringify(tenantId) + ':' + id;
}

function logoutBoundaryKey(tenantId: string, id: string) {
  return logoutBoundaryPrefix + JSON.stringify(tenantId) + ':' + id;
}

function logoutKey(tenantId: string, id: string) {
  return logoutPrefix + sessionId(JSON.stringify([tenantId, id]));
}

function browserLeaseKey(tenantId: string, id: string) {
  return browserLeasePrefix + sessionId(JSON.stringify([tenantId, id]));
}

function accountBrowserPrefix(accountKey: string) {
  return browserLeasePrefix + accountKey + ':';
}

function revokedBrowserLease(scope: string | undefined, accountKey: string, cutoff: Date | undefined) {
  if (!scope || !cutoff) return false;
  const browser = scope.slice(accountBrowserPrefix(accountKey).length);
  const generation = browser.slice(browser.indexOf(':') + 1);
  return generation === 'initial' || Date.parse(generation) < cutoff.getTime();
}

function prunedKey(tenantId: string, id: string) {
  return prunedPrefix + sessionId(JSON.stringify([tenantId, id]));
}

async function findPrunedOwner(database: DbTransaction | ReturnType<typeof getDb>, tenantId: string, id: string, now: Date) {
  const [entry] = await database.select({ identifier: verification.identifier }).from(verification).where(and(
    eq(verification.id, prunedKey(tenantId, id)), gt(verification.expiresAt, now),
  )).limit(1);
  return entry?.identifier.startsWith(prunedPrefix) ? entry.identifier.slice(prunedPrefix.length) : undefined;
}

async function recordRemovedLeases(transaction: DbTransaction, tenantId: string, userId: string,
  leases: { id: string; createdAt: Date }[], now: Date) {
  if (!leases.length) return;
  await transaction.insert(verification).values(leases.map(({ id, createdAt }) => ({
    id: prunedKey(tenantId, id), identifier: prunedPrefix + userId, value: createdAt.toISOString(),
    expiresAt: new Date(now.getTime() + expiresIn), createdAt: now, updatedAt: now,
  }))).onConflictDoNothing();
}

async function relatedSessionIds(transaction: DbTransaction, tenantId: string, userId: string, id: string,
  now: Date, forLogout = false) {
  const cutoff = forLogout ? sql`AND NOT EXISTS (
    SELECT 1 FROM ${verification} AS boundary WHERE boundary.id=${logoutBoundaryKey(tenantId, '')} || rotations.id
      AND boundary.identifier=${logoutBoundaryPrefix+userId} AND boundary.expires_at>${now.toISOString()}
  )` : sql.empty();
  const {rows}=await transaction.execute<{id:string}>(sql`
    WITH RECURSIVE rotations(id) AS (
      SELECT ${id}::text
      UNION
      SELECT successor.value FROM rotations
      JOIN ${verification} AS successor ON successor.id=${successorKey(tenantId, '')} || rotations.id
      WHERE successor.identifier=${successorPrefix+userId} AND successor.expires_at>${now.toISOString()}
      ${cutoff}
    ) SELECT id FROM rotations
  `);
  return rows.map(row=>row.id);
}

async function latestLogout(transaction: DbTransaction, tenantId: string, userId: string, related: string[], now: Date) {
  const [logout] = await transaction.select({ createdAt: verification.createdAt, expiresAt: verification.expiresAt })
    .from(verification).where(and(
      inArray(verification.id, related.map(leaseId => logoutKey(tenantId, leaseId))),
      eq(verification.identifier, logoutPrefix + JSON.stringify([tenantId, userId])),
      gt(verification.expiresAt, now),
    )).orderBy(desc(verification.createdAt)).limit(1);
  return logout;
}

async function recordLogout(transaction: DbTransaction, tenantId: string, userId: string,
  leases: Iterable<string>, createdAt: Date, expiresAt: Date) {
  const identifier = logoutPrefix + JSON.stringify([tenantId, userId]);
  await transaction.insert(verification).values([...leases].map(id => ({
    id: logoutKey(tenantId, id), identifier, value: "signed-out",
    expiresAt, createdAt, updatedAt: createdAt,
  }))).onConflictDoUpdate({
    target: verification.id, set: { createdAt, expiresAt, updatedAt: createdAt },
    setWhere: and(eq(verification.identifier, identifier), lt(verification.createdAt, createdAt)),
  });
}

async function storedBrowserLease(transaction: DbTransaction, tenantId: string, userId: string, id: string, now: Date) {
  const [entry] = await transaction.select({ identifier: verification.identifier, createdAt: verification.createdAt })
    .from(verification).where(and(eq(verification.id, browserLeaseKey(tenantId, id)), gt(verification.expiresAt, now))).limit(1);
  return entry?.identifier.startsWith(accountBrowserPrefix(JSON.stringify([tenantId, userId]))) ? entry : undefined;
}

async function findSuccessor(database: DbTransaction | ReturnType<typeof getDb>, tenantId: string, id: string, now: Date) {
  const [successor] = await database.select({ identifier: verification.identifier, id: verification.value }).from(verification)
    .where(and(eq(verification.id, successorKey(tenantId, id)), gt(verification.expiresAt, now))).limit(1);
  return successor;
}

function validOrigin(request: Request) {
  return request.headers.get("origin") === new URL(process.env.DAYMARK_APP_URL!).origin;
}

export function GET() {
  try { return Response.json(authConfiguration(), { headers: { "Cache-Control": "no-store" } }); }
  catch { return Response.json({ error: "Sign-in is still being prepared. Try again shortly." }, { status: 503 }); }
}

export async function POST(request: Request) {
  if (!validOrigin(request)) return Response.json({ error: "Request origin rejected." }, { status: 403 });
  const input = await request.json().catch(() => null);
  if (!input || typeof input.idToken !== "string" || input.idToken.length > 20000) return Response.json({ error: "Sign in again." }, { status: 400 });
  const deviceId = input.deviceRecoveryId;
  if (deviceId !== undefined && (typeof deviceId !== "string" || !randomId.test(deviceId))) {
    return Response.json({ error: "Start device recovery again." }, { status: 400 });
  }
  const browserId = input.browserId;
  if (browserId !== undefined && (typeof browserId !== "string" || !randomId.test(browserId))) {
    return Response.json({ error: "Sign in again." }, { status: 400 });
  }
  try {
    const auth = tenantAuth();
    const identity = await auth.verifyIdToken(input.idToken, true);
    const authenticatedAt = new Date(identity.auth_time * 1000);
    const email = identity.email;
    if (!email || Date.now() / 1000 - identity.auth_time > 300) return Response.json({ error: "Sign in again." }, { status: 401 });
    const account = await auth.getUser(identity.uid);
    const revokedBefore = Date.parse(account.tokensValidAfterTime ?? "");
    if (account.disabled || authenticatedAt.getTime() < revokedBefore) return Response.json({ error: "Sign in again." }, { status: 401 });
    const [known] = await getDb().select({ left: user.deactivatedAt, unconfirmed: user.emailUnconfirmed }).from(user).where(eq(user.id, identity.uid)).limit(1);
    if (known?.left) return Response.json({ error: "Your account was deactivated. Ask an admin of your workspace.", code: "DEACTIVATED" }, { status: 403 });
    // Nobody gets in by opening an account alone. The invitation, or setting up the app, makes somebody a person here.
    const invitation = known ? null : await readInvitation(input.invitation);
    if (!known && !invitation) return Response.json({ error: "There is no account for this email address. Ask an admin to invite you.", code: "NO_ACCOUNT" }, { status: 403 });
    const sameEmail = account.email?.toLowerCase() === email.toLowerCase();
    let verified = sameEmail && identity.email_verified === true && account.emailVerified === true;
    if (sameEmail && !verified && invitation?.state === "open" && invitation.proven && invitation.email === email.toLowerCase()) {
      // The invitation reached this mailbox, so it also proves the address.
      await auth.updateUser(identity.uid, { emailVerified: true });
      verified = true;
    }
    if (!sameEmail || (!verified && !invitation && !known?.unconfirmed)) {
      return Response.json({ error: "Verify your email address before signing in.", code: "EMAIL_VERIFICATION_REQUIRED" }, { status: 403 });
    }
    const revocationCutoff = Number.isFinite(revokedBefore) ? new Date(revokedBefore) : undefined;
    const name = normalizeUserName(input.name ?? identity.name ?? email.split("@")[0]);
    if (!name || !isIanaTimezone(input.timezone)) return Response.json({ error: "Enter a valid name and time zone." }, { status: 400 });
    const tenantId = authConfiguration().tenantId;
    const accountKey = JSON.stringify([tenantId, identity.uid]);
    const identifier = issuancePrefix + accountKey;
    const confirmationIdentifier = confirmationPrefix + accountKey;
    const browserScope = browserId
      ? `${accountBrowserPrefix(accountKey)}${sessionId(browserId)}:${revocationCutoff?.toISOString() ?? 'initial'}`
      : undefined;
    const previousCookie = sessionCookie(request.headers);
    const previousSessionId = previousCookie ? sessionId(previousCookie) : null;
    const recoveryProof = deviceId ? `device:${deviceId}` : previousCookie;
    const recoveryIdentifier = recoveryProof
      ? recoveryPrefix + JSON.stringify([tenantId, identity.uid, sessionId(recoveryProof)])
      : null;
    const session = await retryExchange(() => getDb().transaction(async (transaction) => {
      if (!await tryIssuanceLock(transaction, identifier)) return exchangeBusy;
      const now = new Date();
      const related = previousSessionId ? await relatedSessionIds(transaction, tenantId, identity.uid, previousSessionId, now) : [];
      const chainLogout = related.length ? await latestLogout(transaction, tenantId, identity.uid, related, now) : undefined;
      const storedBinding = previousSessionId ? await storedBrowserLease(transaction, tenantId, identity.uid, previousSessionId, now) : undefined;
      const storedLogout = storedBinding ? await latestLogout(transaction, tenantId, identity.uid, [storedBinding.identifier], now) : undefined;
      const previousLogout = storedBinding && storedLogout && storedBinding.createdAt <= storedLogout.createdAt &&
        (!chainLogout || chainLogout.createdAt < storedLogout.createdAt) ? storedLogout : chainLogout;
      const browserLogout = browserScope ? await latestLogout(transaction, tenantId, identity.uid, [browserScope], now) : undefined;
      const predecessorRevoked = revokedBrowserLease(storedBinding?.identifier, accountKey, revocationCutoff);
      // A revoked browser scope can still report a logout while a new provider login
      // is in flight. It can end its old leases, but the new scope records its own logout.
      if ([predecessorRevoked ? undefined : previousLogout, browserLogout]
        .some(logout => logout && logout.createdAt >= authenticatedAt)) {
        return { kind: "signed-out" as const };
      }
      // Calendar disconnect locks the host before dropping pending authorizations linked to sessions.
      const [profile] = await transaction.select({ username: user.username, left: user.deactivatedAt, unconfirmed: user.emailUnconfirmed }).from(user)
        .where(eq(user.id, identity.uid)).for("no key update");
      if (profile?.left) return { kind: "signed-out" as const };
      const forUser = eq(sessions.userId, identity.uid);
      // Remember this browser's same-account lease before removing expired or revoked leases.
      const [predecessor] = previousSessionId
        ? await transaction.select({ id: sessions.id }).from(sessions).where(and(forUser, eq(sessions.id, previousSessionId)))
        : [];
      const predecessorOwned = previousSessionId && (predecessor ||
        (await findSuccessor(transaction, tenantId, previousSessionId, now))?.identifier === successorPrefix + identity.uid ||
        await findPrunedOwner(transaction, tenantId, previousSessionId, now) === identity.uid);
      const expired = lte(sessions.expiresAt, now);
      const unusable = revocationCutoff
        ? or(expired, lt(sessions.createdAt, revocationCutoff))
        : expired;
      const pruned = await transaction.delete(sessions).where(and(forUser, unusable))
        .returning({ id: sessions.id, createdAt: sessions.createdAt });
      await recordRemovedLeases(transaction, tenantId, identity.uid, pruned, now);

      // A browser that missed the replacement response can retrieve the same live lease.
      if (recoveryProof && recoveryIdentifier) {
        const [recovery] = await transaction.select({ nonce: verification.value }).from(verification)
          .where(and(eq(verification.identifier, recoveryIdentifier), gt(verification.expiresAt, now)))
          .orderBy(desc(verification.createdAt), desc(verification.id)).limit(1);
        if (recovery) {
          const cookie = replacementCookie(recoveryProof, recovery.nonce);
          const recoveredId = sessionId(cookie);
          const recovered = await relatedSessionIds(transaction, tenantId, identity.uid, recoveredId, now);
          const recoveredLogout = await latestLogout(transaction, tenantId, identity.uid, recovered, now);
          if (recoveredLogout && recoveredLogout.createdAt >= authenticatedAt) {
            const recoveredBinding = await storedBrowserLease(transaction, tenantId, identity.uid, recoveredId, now);
            if (!revokedBrowserLease(recoveredBinding?.identifier, accountKey, revocationCutoff)) {
              return { kind: "signed-out" as const };
            }
          }
          const [lease] = await transaction.select({ expiresAt: sessions.expiresAt }).from(sessions)
            .where(and(forUser, eq(sessions.id, recoveredId)));
          if (lease) return { kind: "session" as const, cookie, expiresAt: lease.expiresAt };
          // A consumed device ID remains bound to its original lease, including
          // when the browser missed the cookie and the original lease rotated.
          if (deviceId) return { kind: "stale-exchange" as const };
        }
      }

      if (previousSessionId) {
        // A confirmed device replacement can rotate the predecessor while
        // saving recovery only under the device ID.
        const successors = related.filter((id) => id !== previousSessionId);
        if (successors.length) {
          const [replacement] = await transaction.select({ id: sessions.id }).from(sessions)
            .where(and(forUser, inArray(sessions.id, successors))).limit(1);
          if (replacement) return { kind: "stale-exchange" as const };
        }
      }

      const otherLeases = previousSessionId ? and(forUser, ne(sessions.id, previousSessionId)) : forUser;
      const [leases] = await transaction.select({ total: count() }).from(sessions).where(otherLeases);
      const [issued] = await transaction.select({ total: count() }).from(verification)
        .where(and(eq(verification.identifier, identifier), gt(verification.expiresAt, now),
          revocationCutoff ? or(
            and(eq(verification.value, "session-issued"), gte(verification.createdAt, revocationCutoff)),
            and(ne(verification.value, "session-issued"), gte(verification.value, revocationCutoff.toISOString())),
          ) : undefined));
      if (issued.total >= issuanceLimit) return null;
      const replacementCount = Math.max(0, leases.total + 1 - activeLeaseLimit);
      const [confirmation] = deviceId
        ? await transaction.delete(verification).where(and(
          eq(verification.id, confirmationPrefix + sessionId(deviceId)),
          eq(verification.identifier, confirmationIdentifier), gt(verification.expiresAt, now),
        )).returning({ replacementCount: verification.value })
        : [];
      if (replacementCount && confirmation?.replacementCount !== String(replacementCount)) {
        const current = transaction.select({ id: verification.id }).from(verification)
          .where(and(eq(verification.identifier, confirmationIdentifier), gt(verification.expiresAt, now)))
          .orderBy(desc(verification.createdAt), desc(verification.id)).limit(activeLeaseLimit - 1);
        await transaction.delete(verification).where(and(eq(verification.identifier, confirmationIdentifier), notInArray(verification.id, current)));
        const deviceRecoveryId = randomUUID();
        await transaction.insert(verification).values({
          id: confirmationPrefix + sessionId(deviceRecoveryId), identifier: confirmationIdentifier,
          value: String(replacementCount), expiresAt: new Date(now.getTime() + issuanceWindow),
          createdAt: now, updatedAt: now,
        });
        return { kind: "device-limit" as const, replacementCount, staleRecovery: Boolean(deviceId), deviceRecoveryId };
      }
      if (deviceId && !confirmation) return { kind: "stale-exchange" as const };

      const oldest = replacementCount
        ? transaction.select({ id: sessions.id }).from(sessions).where(otherLeases)
          .orderBy(sessions.updatedAt, sessions.id).limit(replacementCount)
        : undefined;
      const displaced = or(
        previousSessionId ? eq(sessions.id, previousSessionId) : undefined,
        oldest ? inArray(sessions.id, oldest) : undefined,
      );
      const replaced = displaced
        ? await transaction.delete(sessions).where(and(forUser, displaced))
          .returning({ id: sessions.id, createdAt: sessions.createdAt })
        : [];
      await recordRemovedLeases(transaction, tenantId, identity.uid, replaced, now);

      // Reclaim expired issuance and recovery records without waiting on another cleanup.
      const expiredIssuances = transaction.select({ id: verification.id }).from(verification)
        .where(and(like(verification.identifier, issuancePrefix + "%"), lte(verification.expiresAt, now)))
        .orderBy(verification.expiresAt, verification.id)
        .limit(issuanceCleanupLimit)
        .for("update", { skipLocked: true });
      await transaction.delete(verification).where(inArray(verification.id, expiredIssuances));

      // Never link a native UID to a different existing host based on email alone.
      if (profile) {
        if (profile.username) {
          try { await claimUsername(transaction, profile.username, identity.uid); }
          catch (error) { if (!(error instanceof UsernameTakenError)) throw error; }
        }
        if (verified && profile.unconfirmed) await transaction.update(user).set({ emailVerified: true, emailUnconfirmed: false }).where(eq(user.id, identity.uid));
      } else {
        await join(transaction, input.invitation, { id: identity.uid, email: email.toLowerCase(), name, timezone: input.timezone, verified });
      }
      const nonce = randomBytes(32).toString("base64url");
      const recoverable = recoveryProof && (replaced.length > 0 || predecessorOwned || deviceId);
      const cookie = recoverable ? replacementCookie(recoveryProof, nonce) : nonce;
      const id = sessionId(cookie);
      const expiresAt = new Date(now.getTime() + expiresIn);
      // Preserve the native authentication time used by session revocation checks.
      await transaction.insert(sessions).values({
        id, token: id, userId: identity.uid, createdAt: authenticatedAt,
        expiresAt, updatedAt: now,
      });
      if (browserScope) {
        await transaction.insert(verification).values({
          id: browserLeaseKey(tenantId, id), identifier: browserScope, value: id,
          expiresAt, createdAt: now, updatedAt: now,
        });
      }
      if (previousSessionId && predecessorOwned) {
        if (previousLogout) {
          // Preserve the last logout before the predecessor starts pointing to a new lease.
          await recordLogout(transaction, tenantId, identity.uid, [previousSessionId],
            previousLogout.createdAt, previousLogout.expiresAt);
        }
        const boundaryId = logoutBoundaryKey(tenantId, previousSessionId);
        const boundaryIdentifier = logoutBoundaryPrefix + identity.uid;
        const boundary = previousLogout || (await transaction.select({ id: verification.id }).from(verification).where(and(
            gt(verification.expiresAt, now),
            or(and(eq(verification.id, boundaryId), eq(verification.identifier, boundaryIdentifier)),
              revocationCutoff ? and(inArray(verification.id, related.map(leaseId => prunedKey(tenantId, leaseId))),
                eq(verification.identifier, prunedPrefix + identity.uid), like(verification.value, "%T%Z"),
                lt(verification.value, revocationCutoff.toISOString())) : undefined),
        )).limit(1))[0];
        if (boundary) {
          await transaction.insert(verification).values({
            id: boundaryId, identifier: boundaryIdentifier, value: "reauthenticated",
            expiresAt, createdAt: now, updatedAt: now,
          }).onConflictDoUpdate({ target: verification.id, set: { expiresAt, updatedAt: now } });
        }
        await transaction.insert(verification).values({
          id: successorKey(tenantId, previousSessionId), identifier: successorPrefix + identity.uid, value: id,
          expiresAt, createdAt: now, updatedAt: now,
        }).onConflictDoUpdate({ target: verification.id, set: { value: id, expiresAt, updatedAt: now } });
      }
      if (recoverable && recoveryIdentifier) {
        // An expired predecessor-cookie mapping may be refreshed. Device
        // confirmations are consumed once and their bindings remain immutable.
        if (!deviceId) await transaction.delete(verification).where(eq(verification.identifier, recoveryIdentifier));
        await transaction.insert(verification).values({
          id: recoveryPrefix + id, identifier: recoveryIdentifier, value: nonce, expiresAt,
          createdAt: now, updatedAt: now,
        });
      }
      // Issuance is tracked even after a device signs out and its lease is deleted.
      await transaction.insert(verification).values({
        id, identifier, value: authenticatedAt.toISOString(), expiresAt: new Date(now.getTime() + issuanceWindow),
        createdAt: now, updatedAt: now,
      });
      return { kind: "session" as const, cookie, expiresAt };
    }, { isolationLevel: "read committed" }));
    if (session === exchangeBusy) return Response.json({ error: "Sign-in is busy. Try again shortly." }, { status: 503 });
    if (!session) return Response.json({ error: "Too many recent sign-ins. Try again shortly." }, { status: 429 });
    if (session.kind === "signed-out") return Response.json({ error: "This device signed out. Sign in again." }, { status: 401 });
    if (session.kind === "stale-exchange") return Response.json(deviceId
      ? { code: "DEVICE_RECOVERY_UNUSABLE", error: "This device confirmation expired. Sign in again." }
      : { error: "This sign-in was replaced. Use your current session." },
    { status: 401 });
    if (session.kind === "device-limit") {
      const oldest = session.replacementCount === 1 ? "oldest session" : `${session.replacementCount} oldest sessions`;
      return Response.json({
        code: session.staleRecovery ? "DEVICE_RECOVERY_EXPIRED" : "DEVICE_LIMIT",
        replacementCount: session.replacementCount,
        deviceRecoveryId: session.deviceRecoveryId,
        error: session.staleRecovery
          ? `Your previous replacement has ended. Confirm again to replace the ${oldest}.`
          : `Sign out on another device or replace the ${oldest}.`,
      }, { status: 429 });
    }
    const response = NextResponse.json({ ok: true });
    response.cookies.set(sessionCookieName(), session.cookie, {
      httpOnly: true, sameSite: "lax", secure: new URL(process.env.DAYMARK_APP_URL!).protocol === "https:",
      path: "/", maxAge: Math.max(0, Math.ceil((session.expiresAt.getTime() - Date.now()) / 1000)),
    });
    return response;
  } catch (error) {
    if (error instanceof InvitationError) return Response.json({ error: error.message, code: error.code }, { status: 403 });
    const code = (error as { code?: string }).code ?? "unavailable";
    const invalid = ["auth/argument-error", "auth/invalid-id-token", "auth/id-token-expired", "auth/id-token-revoked", "auth/user-disabled", "auth/user-not-found", "auth/tenant-id-mismatch"].includes(code);
    console.error("Managed sign-in failed", { code });
    return Response.json({ error: invalid ? "Sign in again." : "Managed sign-in is unavailable. Try again shortly." }, { status: invalid ? 401 : 503 });
  }
}

export async function DELETE(request: Request) {
  if (!validOrigin(request)) return Response.json({ error: "Request origin rejected." }, { status: 403 });
  const cookie = sessionCookie(request.headers);
  if (cookie) {
    const id = sessionId(cookie);
    const { tenantId } = authConfiguration();
    const database = getDb();
    const [lease] = await database.select({ userId: sessions.userId }).from(sessions)
      .where(eq(sessions.id, id)).limit(1);
    const now = new Date();
    const predecessor = lease ? undefined : await findSuccessor(database, tenantId, id, now);
    const userId = lease?.userId ?? predecessor?.identifier.slice(successorPrefix.length)
      ?? await findPrunedOwner(database, tenantId, id, now);
    if (userId) {
      const accountKey = JSON.stringify([tenantId, userId]);
      const identifier = issuancePrefix + accountKey;
      const removed = await retryExchange(() => database.transaction(async (transaction) => {
        if (!await tryIssuanceLock(transaction, identifier)) return exchangeBusy;
        const now = new Date();
        const related = await relatedSessionIds(transaction,tenantId,userId,id,now,true);
        const binding = await storedBrowserLease(transaction, tenantId, userId, id, now);
        const scope = binding?.identifier;
        const previousLogout = scope ? await latestLogout(transaction, tenantId, userId, [scope], now) : undefined;
        const browserScope = scope && binding && (!previousLogout || binding.createdAt > previousLogout.createdAt) ? scope : undefined;
        const browserLeases = browserScope ? transaction.select({ id: verification.value }).from(verification)
          .where(and(eq(verification.identifier, browserScope), gt(verification.expiresAt, now))) : undefined;
        await transaction.delete(sessions).where(and(eq(sessions.userId, userId), or(
          inArray(sessions.id, related), browserLeases ? inArray(sessions.id, browserLeases) : undefined,
        )));
        // Keep rotation evidence for outstanding exchanges and the browser cutoff for old cookies.
        await recordLogout(transaction, tenantId, userId, related, now, new Date(now.getTime() + issuanceWindow));
        if (browserScope) {
          await recordLogout(transaction, tenantId, userId, [browserScope], now, new Date(now.getTime() + expiresIn));
        }
        return true;
      }));
      if (removed === exchangeBusy) {
        return Response.json({ error: "Sign-out is busy. Try again shortly." }, { status: 503, headers: { "Retry-After": "1" } });
      }
    }
  }
  const response = NextResponse.json({ ok: true });
  const secure = new URL(process.env.DAYMARK_APP_URL!).protocol === "https:";
  response.cookies.set(sessionCookieName(), "", {
    httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 0,
  });
  if (cookie) response.cookies.set(secure ? "__Host-daymark.signout-delay" : "daymark.signout-delay", "1", {
    sameSite: "strict", secure, path: "/", maxAge: 1,
  });
  return response;
}
