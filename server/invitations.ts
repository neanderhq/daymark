import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, count, eq, inArray, isNotNull, isNull, like, lte, ne, or, sql } from "drizzle-orm";

import { emailHtml, emailText } from "../lambda/email-layout.mjs";
import { tenantAuth } from "./auth";
import { bookingEmailConfigured, sendSecurityEmail } from "./booking-email";
import { getDb, type DbTransaction } from "./db";
import { workspaceLogo } from "./profile-photo";
import { normalizeEmail } from "./profile-validation";
import { claimNamedUsername } from "./public-usernames";
import { bookingShare, eventType, invitation, user, verification, workspace, type Role } from "./schema";

const lifetimeMs = 7 * 24 * 60 * 60_000;
const dayMs = 24 * 60 * 60_000;
export const mostEmailsAtOnce = 20;
const mostOpen = 200;
const mostEmailsPerDay = 100;
const sendNamespace = "daymark.people-email:";
export const roleLabels: Record<Role, string> = { admin: "Admin", member: "Member" };
export const isRole = (value: unknown): value is Role => value === "admin" || value === "member";

export class InvitationError extends Error {
  readonly code: "INVITATION_ENDED" | "OTHER_EMAIL" | "LAST_ADMIN";
  constructor(message: string, code: InvitationError["code"] = "INVITATION_ENDED") { super(message); this.code = code; }
}

// Two links open the same invitation. Only the one in the email shows that the address belongs to the person who joins.
type Way = "email" | "copy";
const signature = (id: string, way: Way) => createHmac("sha256", process.env.DAYMARK_APP_SECRET!).update(`daymark.invitation:${way}:${id}`).digest("base64url");
const link = (id: string, way: Way) => new URL(`/invite#token=${id}.${signature(id, way)}`, process.env.DAYMARK_APP_URL).href;
export const invitationLink = (id: string) => link(id, "copy");

function readToken(token: unknown): { id: string; way: Way } | null {
  if (typeof token !== "string") return null;
  const [id, given, more] = token.split(".");
  if (more !== undefined || !/^[0-9a-f-]{36}$/.test(id) || !given) return null;
  for (const way of ["email", "copy"] as const) {
    const right = Buffer.from(signature(id, way)), sent = Buffer.from(given);
    if (right.length === sent.length && timingSafeEqual(right, sent)) return { id, way };
  }
  return null;
}

/** What the page behind a link shows. `null` when the link opens nothing. */
export async function readInvitation(token: unknown, database: Pick<DbTransaction, "select"> = getDb()) {
  const read = readToken(token);
  if (!read) return null;
  const [found] = await database.select({
    id: invitation.id, email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt, acceptedAt: invitation.acceptedAt,
    workspaceId: invitation.workspaceId, workspace: workspace.name, invitedBy: user.name,
  }).from(invitation).innerJoin(workspace, eq(workspace.id, invitation.workspaceId)).leftJoin(user, eq(user.id, invitation.invitedBy))
    .where(eq(invitation.id, read.id)).limit(1);
  if (!found) return null;
  return { ...found, proven: read.way === "email", state: found.acceptedAt ? "used" as const : found.expiresAt <= new Date() ? "ended" as const : "open" as const };
}

/** Makes the account a person of the workspace. It runs inside the sign-in, so nobody is left halfway. */
export async function join(transaction: DbTransaction, token: unknown, person: { id: string; email: string; name: string; timezone: string; verified: boolean }) {
  const read = readToken(token);
  if (read) await transaction.select({ id: invitation.id }).from(invitation).where(eq(invitation.id, read.id)).for("update");
  const found = await readInvitation(token, transaction);
  if (found?.state !== "open") throw new InvitationError(found?.state === "used" ? "This invitation was already used. Sign in instead." : "This invitation has ended. Ask for a new one.");
  if (found.email !== person.email) throw new InvitationError("This invitation is for another email address.", "OTHER_EMAIL");
  const username = await claimNamedUsername(transaction, person.id, person.name);
  await transaction.insert(user).values({
    id: person.id, name: person.name, email: person.email, emailVerified: person.verified, emailUnconfirmed: !person.verified,
    timezone: person.timezone, username, workspaceId: found.workspaceId, role: found.role,
  });
  await transaction.update(invitation).set({ acceptedAt: new Date() }).where(eq(invitation.id, found.id));
}

/** Charged before sending, so that nobody can use the app to fill a stranger's mailbox. */
export function mayEmail(sender: string, mostPerDay: number) {
  return getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${sendNamespace + sender}, 0))`);
    const now = new Date(), mine = eq(verification.identifier, sendNamespace + sender);
    await transaction.delete(verification).where(and(like(verification.identifier, sendNamespace + "%"), lte(verification.expiresAt, now)));
    const [sent] = await transaction.select({ total: count() }).from(verification).where(mine);
    if (sent.total >= mostPerDay) return false;
    await transaction.insert(verification).values({ id: sendNamespace + randomUUID(), identifier: sendNamespace + sender, value: "sent", expiresAt: new Date(now.getTime() + dayMs) });
    return true;
  });
}

async function sendInvitation(id: string, by: { name: string; workspaceId: string }): Promise<boolean> {
  if (!bookingEmailConfigured() || !await mayEmail(by.workspaceId, mostEmailsPerDay)) return false;
  const [open] = await getDb().select({ email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt, workspace: workspace.name })
    .from(invitation).innerJoin(workspace, eq(workspace.id, invitation.workspaceId)).where(eq(invitation.id, id));
  if (!open) return false;
  const plain = (value: string) => value.replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/gi, "").replace(/\s+/g, " ").trim();
  const company = plain(open.workspace) || "a workspace";
  const message = {
    heading: `Join ${company}`, title: `${plain(by.name) || "A colleague"} invited you to take meetings with ${company}.`,
    rows: [{ label: "Your role", value: roleLabels[open.role] }],
    note: "The link works once, for seven days. If you don’t know this company, ignore this email.",
    action: { label: `Join ${company}`, url: link(id, "email") },
  };
  const outcome = await sendSecurityEmail(open.email, `Join ${company} in Neander Meeting Booking`, { text: emailText(message), html: emailHtml(message) });
  if (outcome !== "accepted") { console.error("Invitation email was not accepted", { outcome }); return false; }
  await getDb().update(invitation).set({ sentAt: new Date() }).where(eq(invitation.id, id));
  return true;
}

type Admin = { id: string; name: string; workspaceId: string };
export type Invited = { email: string; sent: boolean; link: string };

/** All or none: a list with a wrong address changes nothing, so it can be corrected and sent again. */
export async function invite(admin: Admin, emails: unknown, role: unknown): Promise<{ error: string; field?: string } | { invited: Invited[] }> {
  if (!isRole(role)) return { error: "Choose Admin or Member." };
  const typed = (Array.isArray(emails) ? emails : []).filter(value => typeof value === "string" && value.trim());
  if (!typed.length) return { error: "Enter at least one email address.", field: "emails" };
  if (typed.length > mostEmailsAtOnce) return { error: `Invite up to ${mostEmailsAtOnce} people at once.`, field: "emails" };
  const wrong = typed.find(value => !normalizeEmail(value));
  if (wrong) return { error: `“${wrong.trim().slice(0, 80)}” is not an email address.`, field: "emails" };
  const wanted = [...new Set(typed.map(value => normalizeEmail(value)!))];

  const made = await getDb().transaction(async (transaction) => {
    await transaction.select({ id: workspace.id }).from(workspace).where(eq(workspace.id, admin.workspaceId)).for("update");
    // Somebody with an account in another workspace can move here. Somebody who was deactivated there can't sign in to say yes.
    const [here] = await transaction.select({ email: user.email, workspaceId: user.workspaceId, left: user.deactivatedAt }).from(user)
      .where(and(inArray(user.email, wanted), or(eq(user.workspaceId, admin.workspaceId), isNotNull(user.deactivatedAt)))).orderBy(asc(user.email)).limit(1);
    if (here) return { error: here.workspaceId !== admin.workspaceId ? `${here.email} can’t join. The account was deactivated in another workspace.`
      : here.left ? `${here.email} was here before. Reactivate them in the list instead.` : `${here.email} is already here.`, field: "emails" };
    const mine = and(eq(invitation.workspaceId, admin.workspaceId), isNull(invitation.acceptedAt));
    const [open] = await transaction.select({ email: invitation.email }).from(invitation).where(and(mine, inArray(invitation.email, wanted))).limit(1);
    if (open) return { error: `${open.email} is already invited. Use “Send again” in the list.`, field: "emails" };
    const [all] = await transaction.select({ total: count() }).from(invitation).where(mine);
    if (all.total + wanted.length > mostOpen) return { error: "Too many invitations are open. Cancel some first." };
    const rows = wanted.map(email => ({ id: randomUUID(), workspaceId: admin.workspaceId, email, role, invitedBy: admin.id, expiresAt: new Date(Date.now() + lifetimeMs) }));
    await transaction.insert(invitation).values(rows);
    return { rows };
  });
  if ("error" in made) return made as { error: string; field?: string };
  const invited: Invited[] = [];
  for (const { id, email } of made.rows!) invited.push({ email, sent: await sendInvitation(id, admin), link: invitationLink(id) });
  return { invited };
}

const openHere = (admin: Admin, id: string) => and(eq(invitation.id, id), eq(invitation.workspaceId, admin.workspaceId), isNull(invitation.acceptedAt));

/** Seven new days for the same link. */
export async function inviteAgain(admin: Admin, id: string): Promise<Invited | null> {
  const [again] = await getDb().update(invitation).set({ expiresAt: new Date(Date.now() + lifetimeMs), invitedBy: admin.id }).where(openHere(admin, id)).returning({ email: invitation.email });
  return again ? { email: again.email, sent: await sendInvitation(id, admin), link: invitationLink(id) } : null;
}

export async function cancelInvitation(admin: Admin, id: string) {
  return (await getDb().delete(invitation).where(openHere(admin, id)).returning({ id: invitation.id })).length > 0;
}

export async function openInvitations(workspaceId: string) {
  return getDb().select({ id: invitation.id, email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt, sentAt: invitation.sentAt })
    .from(invitation).where(and(eq(invitation.workspaceId, workspaceId), isNull(invitation.acceptedAt))).orderBy(asc(invitation.createdAt), asc(invitation.email));
}

/** Whether an address may be written to: nobody has an account with it, and an invitation from the email is open. */
export async function provenInvitation(token: unknown) {
  const found = await readInvitation(token);
  if (found?.state !== "open" || !found.proven) return null;
  const [known] = await getDb().select({ id: user.id }).from(user).where(eq(user.email, found.email)).limit(1);
  return known ? null : found;
}

/** The account that an open invitation is for, when the address has one already. */
export async function accountFor(email: string) {
  const [known] = await getDb().select({ id: user.id }).from(user).where(and(eq(user.email, email), isNull(user.deactivatedAt))).limit(1);
  return known;
}

/** Somebody with an account moves to the workspace that invited them. Their work comes along and nobody there sees it. */
export async function moveTo(token: unknown, personId: string) {
  const emptied = await getDb().transaction(async (transaction) => {
    const read = readToken(token);
    if (read) await transaction.select({ id: invitation.id }).from(invitation).where(eq(invitation.id, read.id)).for("update");
    const found = await readInvitation(token, transaction);
    if (found?.state !== "open") throw new InvitationError(found?.state === "used" ? "This invitation was already used." : "This invitation has ended. Ask for a new one.");
    const [at] = await transaction.select({ workspaceId: user.workspaceId }).from(user).where(eq(user.id, personId)).limit(1);
    // One change of the people at a time, in both workspaces.
    const places = [found.workspaceId, ...(at?.workspaceId ? [at.workspaceId] : [])];
    await transaction.select({ id: workspace.id }).from(workspace).where(inArray(workspace.id, places)).orderBy(workspace.id).for("update");
    const [person] = await transaction.select().from(user).where(eq(user.id, personId)).for("no key update");
    if (!person || person.deactivatedAt || person.workspaceId !== at?.workspaceId) throw new InvitationError("This did not work. Reload the page and try again.");
    if (person.email.toLowerCase() !== found.email) throw new InvitationError("This invitation is for another email address.", "OTHER_EMAIL");
    if (person.workspaceId === found.workspaceId) throw new InvitationError(`You are already in ${found.workspace}.`);
    const old = person.workspaceId;
    const others = old ? await transaction.select({ role: user.role, left: user.deactivatedAt }).from(user).where(and(eq(user.workspaceId, old), ne(user.id, person.id))) : [];
    const active = others.filter(({ left }) => !left);
    if (person.role === "admin" && active.length && !active.some(({ role }) => role === "admin")) throw new InvitationError("You are the only admin of your workspace, and others are in it. Make one of them an admin first, under Settings, then People.", "LAST_ADMIN");
    // The email proof must confirm the native identity as well as the local profile.
    // Otherwise an account that joined through a copied link cannot sign in again.
    if (found.proven) {
      const auth = tenantAuth(), account = await auth.getUser(person.id);
      if (account.email?.toLowerCase() !== found.email) throw new InvitationError("This invitation is for another email address.", "OTHER_EMAIL");
      if (!account.emailVerified) await auth.updateUser(person.id, { emailVerified: true });
    }
    await transaction.update(user).set({
      workspaceId: found.workspaceId, role: found.role, ...(found.proven ? { emailVerified: true, emailUnconfirmed: false } : {}),
    }).where(eq(user.id, person.id));
    // Private in the new place too. What was shown to the old team is not shown to the new one.
    await transaction.update(eventType).set({ team: false, updatedAt: sql`${eventType.updatedAt}` }).where(and(eq(eventType.userId, person.id), eq(eventType.team, true)));
    await transaction.delete(bookingShare).where(or(eq(bookingShare.ownerId, person.id), eq(bookingShare.viewerId, person.id)));
    await transaction.update(invitation).set({ acceptedAt: new Date() }).where(eq(invitation.id, found.id));
    if (!old || active.length) return null;
    // Nobody can open the old workspace any more. People who left it keep their row, because it keeps shared links working.
    await transaction.delete(invitation).where(and(eq(invitation.workspaceId, old), isNull(invitation.acceptedAt)));
    if (others.length) return null;
    const [gone] = await transaction.delete(workspace).where(eq(workspace.id, old)).returning({ id: workspace.id, logo: workspace.logo });
    return gone.logo ? gone.id : null;
  });
  if (emptied) await workspaceLogo(emptied).delete({ ignoreNotFound: true }).catch(() => console.error("The logo of a removed workspace could not be deleted"));
}
