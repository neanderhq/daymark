import { getAuth, tenantAuth } from "../../../server/auth";
import { accountFor, provenInvitation, readInvitation } from "../../../server/invitations";
import { maximumPasswordLength, minimumPasswordLength } from "../../../server/password-reset";
import { publicJsonLimits, readPublicJsonBody } from "../../../server/public-json-body";

/** What the page behind an invitation link shows. The link itself is the permission. */
export async function POST(request: Request) {
  const body = await readPublicJsonBody(request, publicJsonLimits.vote);
  if (body instanceof Response) return body;
  const found = await readInvitation(body?.token);
  if (!found) return Response.json({ state: "gone" });
  const { state, email, workspace, invitedBy } = found;
  if (state !== "open") return Response.json({ state, workspace, invitedBy });
  // An address with an account keeps it. Its person signs in and says yes, instead of choosing a password.
  const account = await accountFor(email);
  if (!account) return Response.json({ state, email, workspace });
  const session = await getAuth().api.getSession({ headers: request.headers });
  return Response.json({ state, email, workspace, account: true, signedIn: session?.user.id === account.id, ...(session?.user.id === account.id ? { here: session.user.workspaceId === found.workspaceId } : {}) });
}

/** Gives an unfinished account from before a new password. Only an invitation that arrived by email can do this. */
export async function PUT(request: Request) {
  const body = await readPublicJsonBody(request, publicJsonLimits.vote);
  if (body instanceof Response) return body;
  const password = body?.password;
  if (typeof password !== "string" || password.length < minimumPasswordLength || password.length > maximumPasswordLength) return Response.json({ error: `Use ${minimumPasswordLength} to ${maximumPasswordLength} characters.` }, { status: 400 });
  const found = await provenInvitation(body?.token);
  if (!found) return Response.json({ error: "This invitation can’t change the password." }, { status: 403 });
  try {
    const account = await tenantAuth().getUserByEmail(found.email);
    if (account.disabled) return Response.json({ error: "This invitation can’t change the password." }, { status: 403 });
    await tenantAuth().updateUser(account.uid, { password, emailVerified: true });
    await tenantAuth().revokeRefreshTokens(account.uid);
    return Response.json({ ok: true });
  } catch (error) {
    console.error("Invitation password failed", { code: (error as { code?: string }).code });
    return Response.json({ error: "Your password could not be saved. Try again shortly." }, { status: 503 });
  }
}
