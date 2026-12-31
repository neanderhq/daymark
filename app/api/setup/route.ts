import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { getDb } from "../../../server/db";
import { takeSamples } from "../../../server/handover";
import { maximumPasswordLength, minimumPasswordLength } from "../../../server/password-reset";
import { normalizeEmail, normalizeUserName, normalizeWorkspaceName } from "../../../server/profile-validation";
import { publicJsonLimits, readPublicJsonBody } from "../../../server/public-json-body";
import { claimNamedUsername } from "../../../server/public-usernames";
import { openFirstAccount, sendSetupLink, SetupError } from "../../../server/publisher";
import { user, workspace } from "../../../server/schema";
import { isIanaTimezone } from "../../../server/timezone";
import { setupRequired } from "../../../server/workspaces";

const sampleHost = "template-calendly-maya";
const done = () => new SetupError(409, "This app is set up already. Sign in instead.");

export async function GET() {
  return Response.json({ setupRequired: await setupRequired() }, { headers: { "Cache-Control": "no-store" } });
}

async function answer(request: Request, run: (body: Record<string, unknown>, email: string) => Promise<Response>) {
  const body = await readPublicJsonBody(request, publicJsonLimits.vote);
  if (body instanceof Response) return body;
  const email = normalizeEmail(body?.email);
  if (!body || !email) return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  try {
    if (!await setupRequired()) throw done();
    return await run(body, email);
  } catch (error) {
    if (error instanceof SetupError) return Response.json({ error: error.message }, { status: error.status });
    console.error("Setup failed", { code: (error as { code?: string }).code });
    return Response.json({ error: "The app could not be set up. Send yourself a new link and try again." }, { status: 503 });
  }
}

/** Sends the link to whoever published the app. Everybody gets the same answer. */
export const POST = (request: Request) => answer(request, async (_body, email) => {
  await sendSetupLink(email);
  return Response.json({ ok: true });
});

/** Makes the first person: Admin of the workspace, with the samples to look at. */
export const PUT = (request: Request) => answer(request, async (body, email) => {
  const company = normalizeWorkspaceName(body.workspace), name = normalizeUserName(body.name), { password, code, timezone } = body;
  if (!company || !name) throw new SetupError(400, "Enter the name of your company and your own name.");
  if (typeof password !== "string" || password.length < minimumPasswordLength || password.length > maximumPasswordLength) throw new SetupError(400, `Use ${minimumPasswordLength} to ${maximumPasswordLength} characters for the password.`);
  if (typeof code !== "string" || !code || code.length > 2048) throw new SetupError(401, "Open the link from the email.");
  await getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended('daymark.setup', 0))`);
    if ((await transaction.select({ id: workspace.id }).from(workspace).limit(1)).length) throw done();
    const id = await openFirstAccount(email, password, code), workspaceId = randomUUID();
    await transaction.insert(workspace).values({ id: workspaceId, name: company });
    await transaction.insert(user).values({
      id, name, email, emailVerified: true, timezone: isIanaTimezone(timezone) ? timezone : "UTC",
      username: await claimNamedUsername(transaction, id, name), workspaceId, role: "admin",
    });
    await takeSamples(transaction, sampleHost, id);
  });
  return Response.json({ ok: true }, { status: 201 });
});
