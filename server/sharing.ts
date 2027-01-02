import { and, asc, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { emailHtml, emailText } from "../lambda/email-layout.mjs";
import { bookingEmailConfigured, sendSecurityEmail } from "./booking-email";
import { getDb, type DbTransaction } from "./db";
import { mayEmail } from "./invitations";
import { booking, bookingShare, eventType, user, type ShareLevel } from "./schema";

const mostEmailsPerDay = 20;
export const isShareLevel = (value: unknown): value is ShareLevel => value === "read" || value === "manage";

const owner = alias(user, "owner"), viewer = alias(user, "viewer");
/** A share only counts while both people are active in the same workspace, whatever is left in the table. */
const counts = and(eq(owner.workspaceId, viewer.workspaceId), isNull(owner.deactivatedAt), isNull(viewer.deactivatedAt));

/** Whose bookings somebody may open, besides their own. */
export function sharedWith(viewerId: string) {
  return getDb().select({ id: owner.id, name: owner.name, email: owner.email, username: owner.username, level: bookingShare.level }).from(bookingShare)
    .innerJoin(owner, eq(owner.id, bookingShare.ownerId)).innerJoin(viewer, eq(viewer.id, bookingShare.viewerId))
    .where(and(eq(bookingShare.viewerId, viewerId), counts)).orderBy(sql`lower(${owner.name})`, owner.id);
}

/** Who may open somebody's bookings. */
export function sharedBy(ownerId: string) {
  return getDb().select({ id: viewer.id, name: viewer.name, email: viewer.email, level: bookingShare.level }).from(bookingShare)
    .innerJoin(owner, eq(owner.id, bookingShare.ownerId)).innerJoin(viewer, eq(viewer.id, bookingShare.viewerId))
    .where(and(eq(bookingShare.ownerId, ownerId), counts)).orderBy(sql`lower(${viewer.name})`, viewer.id);
}

export type BookingAccess = { hostId: string; level: "own" | ShareLevel };

/** The one place that decides who may open a booking. Without access it looks as if the booking did not exist. */
export async function bookingAccess(viewerId: string, bookingId: string): Promise<BookingAccess | null> {
  const [found] = await getDb().select({ hostId: booking.hostId }).from(booking).where(eq(booking.id, bookingId)).limit(1);
  if (!found) return null;
  if (found.hostId === viewerId) return { hostId: viewerId, level: "own" };
  const share = (await sharedWith(viewerId)).find(({ id }) => id === found.hostId);
  return share ? { hostId: found.hostId, level: share.level } : null;
}

/** The host whose booking somebody may change, or the answer for everybody else. */
export async function managedHost(viewerId: string, bookingId: string): Promise<string | Response> {
  const access = await bookingAccess(viewerId, bookingId);
  if (!access) return Response.json({ error: "You can’t open this booking any more. If a colleague shared it with you, the sharing has ended." }, { status: 404 });
  if (access.level === "read") return Response.json({ error: "You can see this meeting but not change it." }, { status: 403 });
  return access.hostId;
}

export function colleagues(workspaceId: string, me: string) {
  return getDb().select({ id: user.id, name: user.name, email: user.email }).from(user)
    .where(and(eq(user.workspaceId, workspaceId), isNull(user.deactivatedAt), ne(user.id, me))).orderBy(sql`lower(${user.name})`, user.id);
}

/** Event types that colleagues show to the team. It says nothing about who booked them. */
export function teamEventTypes(workspaceId: string, me: string) {
  return getDb().select({
    id: eventType.id, name: eventType.name, description: eventType.description, durationMinutes: eventType.durationMinutes, slug: eventType.slug, active: eventType.active,
    requireEmailCode: eventType.requireEmailCode, bringsOthers: eventType.bringsOthers, host: { id: user.id, name: user.name }, username: user.username,
  }).from(eventType).innerJoin(user, eq(user.id, eventType.userId))
    .where(and(eq(eventType.team, true), isNull(eventType.deletedAt), eq(user.workspaceId, workspaceId), isNull(user.deactivatedAt), ne(user.id, me)))
    .orderBy(desc(eventType.active), asc(sql`lower(${user.name})`), asc(eventType.name), asc(eventType.id));
}

type Owner = { id: string; name: string; workspaceId: string };

/** `false` when this person is not a colleague. */
export async function shareBookings(from: Owner, to: string, level: ShareLevel) {
  if (to === from.id) return false;
  const shared = await getDb().transaction(async (transaction) => {
    const [colleague] = await transaction.select({ email: user.email, wants: user.teamEmails, unconfirmed: user.emailUnconfirmed }).from(user)
      .where(and(eq(user.id, to), eq(user.workspaceId, from.workspaceId), isNull(user.deactivatedAt))).for("share");
    if (!colleague) return null;
    const [before] = await transaction.select({ level: bookingShare.level }).from(bookingShare).where(and(eq(bookingShare.ownerId, from.id), eq(bookingShare.viewerId, to)));
    await transaction.insert(bookingShare).values({ ownerId: from.id, viewerId: to, level }).onConflictDoUpdate({ target: [bookingShare.ownerId, bookingShare.viewerId], set: { level } });
    return { ...colleague, first: !before };
  });
  if (!shared) return false;
  if (shared.first && shared.wants && !shared.unconfirmed) await tell(shared.email, from, level).catch(() => console.error("Sharing email could not be sent"));
  return true;
}

export async function stopSharing(ownerId: string, viewerId: string) {
  await getDb().delete(bookingShare).where(and(eq(bookingShare.ownerId, ownerId), eq(bookingShare.viewerId, viewerId)));
}

/** For somebody who leaves the workspace: what they shared ends, and so does what others shared with them. */
export async function endSharing(transaction: DbTransaction, id: string) {
  await transaction.delete(bookingShare).where(or(eq(bookingShare.ownerId, id), eq(bookingShare.viewerId, id)));
}

async function tell(email: string, from: Owner, level: ShareLevel) {
  if (!bookingEmailConfigured() || !await mayEmail(`share:${from.id}`, mostEmailsPerDay)) return;
  const name = from.name.replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/gi, "").replace(/\s+/g, " ").trim() || "A colleague";
  const message = {
    heading: `${name} shared their bookings with you`, title: level === "manage" ? "You can see, move and cancel their meetings." : "You can see their meetings. Only they can change them.",
    rows: [], note: "Find them on the Bookings page. You can switch these emails off under Settings, then Notifications.",
    action: { label: "See the bookings", url: new URL(`/dashboard/bookings?of=${encodeURIComponent(from.id)}`, process.env.DAYMARK_APP_URL).href },
  };
  const outcome = await sendSecurityEmail(email, message.heading, { text: emailText(message), html: emailHtml(message) });
  if (outcome !== "accepted") console.error("Sharing email was not accepted", { outcome });
}
