import { and, asc, count, desc, eq, isNull } from "drizzle-orm";

import { getAuth } from "../../../server/auth";
import { getDb } from "../../../server/db";
import { invalidSlugMessage, isReservedUsername, normalizeSlug, reservedUsernameMessage } from "../../../server/profile-validation";
import { changeUsername, isRetiredDemoEvent, UsernameTakenError } from "../../../server/public-usernames";
import { ensureSchedulingDefaults, hasOnlyKeys, invalidEventDetailsMessage, isUniqueViolation, readJsonBody, validateEventInput } from "../../../server/scheduling";
import { teamEventTypes } from "../../../server/sharing";
import { bookingLink, eventType, handedPage, user } from "../../../server/schema";

const fields = ["name", "description", "durationMinutes", "location", "slug", "active", "requireEmailCode", "bringsOthers", "team"];
const onlyEventMessage = "This is your only event type. Add another one first, or pause this one.";
const retiredEventResponse = () => Response.json({ error: "This link can’t be used any more. Choose another ending.", field: "slug" }, { status: 409 });

async function save(request: Request, create: boolean) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to manage your booking pages." }, { status: 401 });

  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, create ? [...fields, "copyOf"] : [...fields, "username", "id", "savedAt"])) {
    return Response.json({ error: invalidEventDetailsMessage }, { status: 400 });
  }
  const validated = validateEventInput(body);
  if (!validated.ok) {
    return Response.json({ error: validated.error, field: validated.field }, { status: 400 });
  }

  const id = body.id;
  if (id !== undefined && (typeof id !== "string" || id.length === 0 || id.length > 128)) {
    return Response.json({ error: "Booking page not found." }, { status: 404 });
  }
  let username: string | undefined;
  if (body.username !== null && body.username !== undefined) {
    const normalized = normalizeSlug(body.username);
    if (normalized === null || isReservedUsername(normalized)) {
      return Response.json({ error: normalized === null ? invalidSlugMessage : reservedUsernameMessage }, { status: 400 });
    }
    username = normalized;
  }

  const hostId = session.user.id;
  await ensureSchedulingDefaults(hostId);
  try {
    return await getDb().transaction(async (transaction) => {
      const [owner] = await transaction.select({ username: user.username }).from(user)
        .where(eq(user.id, hostId)).for("no key update");
      if (!owner) return Response.json({ error: "Sign in to manage your booking pages." }, { status: 401 });
      // A page that was handed over keeps its address, so it can't get a second meaning.
      const [handed] = await transaction.select({ slug: handedPage.slug }).from(handedPage).where(and(eq(handedPage.userId, hostId), eq(handedPage.slug, validated.value.slug))).limit(1);
      if (create) {
        if (handed) return retiredEventResponse();
        if (!owner.username) return Response.json({ error: "Choose your name in the link first: Settings, then Profile." }, { status: 409 });
        if (isRetiredDemoEvent(owner.username, validated.value.slug, hostId)) return retiredEventResponse();
        // A copy brings the questions along, and the hours, limits and reminders only when they are your own.
        const copied = typeof body.copyOf === "string" ? body.copyOf : null;
        const [like] = copied ? await transaction.select({ userId: eventType.userId, hoursSetId: eventType.hoursSetId, limits: eventType.limits, questions: eventType.questions, reminders: eventType.reminders }).from(eventType).where(and(eq(eventType.id, copied), isNull(eventType.deletedAt))) : [];
        const allowed = like && (like.userId === hostId || (await teamEventTypes(session.user.workspaceId, hostId)).some(event => event.id === copied));
        if (copied && !allowed) return Response.json({ error: "The event type you are copying is gone. Reload the page." }, { status: 404 });
        const [page] = await transaction.insert(eventType).values({
          ...(like ? { questions: like.questions, ...(like.userId === hostId ? { hoursSetId: like.hoursSetId, limits: like.limits, reminders: like.reminders } : {}) } : {}), ...validated.value, id: crypto.randomUUID(), userId: hostId,
        }).returning();
        return Response.json(page, { status: 201 });
      }

      const condition = and(eq(eventType.userId, hostId), isNull(eventType.deletedAt), id ? eq(eventType.id, id) : eq(eventType.isDefault, true));
      const [existing] = await transaction.select().from(eventType).where(condition).for("update");
      if (!existing) return Response.json({ error: "Booking page not found." }, { status: 404 });
      // Pages opened before an update do not send when they were loaded.
      if (body.savedAt !== undefined && body.savedAt !== existing.updatedAt.toISOString()) {
        return Response.json({ error: "This page was changed somewhere else after you opened it. Reload to see the newest version, then make your change again.", field: "savedAt" }, { status: 409 });
      }
      if (!existing.isDefault && validated.value.slug !== existing.slug) {
        return Response.json({ error: "The link stays as it is, so links you already shared keep working.", field: "slug" }, { status: 400 });
      }
      if (!existing.isDefault && username !== undefined) {
        return Response.json({ error: "Change your name in the link under Settings, then Profile." }, { status: 400 });
      }
      if (handed && validated.value.slug !== existing.slug) return retiredEventResponse();
      const nextUsername = username ?? owner.username;
      if ((existing.slug !== validated.value.slug || nextUsername !== owner.username)
          && isRetiredDemoEvent(nextUsername, validated.value.slug, hostId)) return retiredEventResponse();
      if (username !== undefined && username !== owner.username) {
        await changeUsername(transaction, hostId, owner.username, username);
      }
      const [page] = await transaction.update(eventType).set(validated.value).where(condition).returning();
      return Response.json({ ...page, username: username ?? owner.username });
    });
  } catch (error) {
    if (isUniqueViolation(error, "event_type_userId_slug_unique")) {
      return Response.json({ error: "Another event type already uses this link. Choose another ending.", field: "slug" }, { status: 409 });
    }
    if (error instanceof UsernameTakenError || isUniqueViolation(error, "user_username_unique")) {
      return Response.json({ error: "Somebody else already uses this name. Choose another one." }, { status: 409 });
    }
    throw error;
  }
}

/** Its links stop. Meetings that are booked stay, with the name and place they had. */
export async function DELETE(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in to manage your booking pages." }, { status: 401 });
  const body = await readJsonBody(request);
  if (!body || !hasOnlyKeys(body, ["id"]) || typeof body.id !== "string") return Response.json({ error: "Booking page not found." }, { status: 404 });
  const hostId = session.user.id, mine = and(eq(eventType.userId, hostId), isNull(eventType.deletedAt)), wanted = eq(eventType.id, body.id);
  return getDb().transaction(async (transaction) => {
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, hostId)).for("no key update");
    const [existing] = await transaction.select({ isDefault: eventType.isDefault }).from(eventType).where(and(mine, wanted)).for("update");
    if (!existing) return Response.json({ error: "This event type was deleted already." }, { status: 404 });
    const [all] = await transaction.select({ total: count() }).from(eventType).where(mine);
    if (all.total < 2) return Response.json({ error: onlyEventMessage }, { status: 409 });
    await transaction.update(eventType).set({ deletedAt: new Date(), active: false, isDefault: false }).where(wanted);
    if (existing.isDefault) {
      // Links for one booking and polls belong to the first event type, so another one takes its place.
      const [next] = await transaction.select({ id: eventType.id }).from(eventType).where(mine).orderBy(desc(eventType.active), asc(eventType.createdAt), asc(eventType.id)).limit(1);
      await transaction.update(eventType).set({ isDefault: true }).where(eq(eventType.id, next.id));
    }
    await transaction.update(bookingLink).set({ status: "deleted" }).where(and(eq(bookingLink.eventTypeId, body.id as string), eq(bookingLink.status, "active")));
    return Response.json({ ok: true });
  });
}

export const POST = (request: Request) => save(request, true);
export const PATCH = (request: Request) => save(request, false);
export const PUT = PATCH;
