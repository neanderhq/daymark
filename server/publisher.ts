import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

import { authConfiguration, identityRequest, tenantAuth } from "./auth";
import { normalizeEmail } from "./profile-validation";

const requireRuntime = createRequire(`${process.cwd()}/package.json`);
const firstPublisherPath = "/cloud/auth/first-publisher";
const publisherAdapter = "/run/secrets/publisher.cjs";

export class SetupError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const unavailable = () => new SetupError(503, "Neander can’t say right now who published this app. Try again in a moment.");
const wrongEmail = () => new SetupError(403, "Use the email address you published this app with in Neander.");

async function publishedBy(address: string): Promise<unknown> {
  const endpoint = URL.parse(address), runtime = URL.parse(process.env.NEANDER_PUBLISHED_RUNTIME_URL ?? "");
  if (process.env.NEANDER_AUTH_CREDENTIAL_MODE !== "app-pass" || runtime?.protocol !== "https:"
    || runtime.href !== `${runtime.origin}/` || endpoint?.href !== `${runtime.origin}${firstPublisherPath}`) throw unavailable();
  let response: Response;
  try { response = await requireRuntime(publisherAdapter).requestFirstPublisher(); } catch { throw unavailable(); }
  if (response.status === 409) throw new SetupError(409, "Whoever published this app has to verify their account in Neander first.");
  if (!response.ok) throw unavailable();
  return (await response.json().catch(() => null))?.email;
}

async function previewOwner(): Promise<unknown> {
  const helper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
  if (!helper?.startsWith("/")) throw unavailable();
  try { return await requireRuntime(helper).requestPreviewOwner(); } catch { throw unavailable(); }
}

/** Neander knows who published the app. Only that person can be the first one in it. */
async function firstPerson() {
  const address = process.env.NEANDER_AUTH_FIRST_PUBLISHER_URL;
  const email = normalizeEmail(address === undefined ? await previewOwner() : await publishedBy(address));
  if (!email) throw unavailable();
  return email;
}

async function ask(action: string, body: Record<string, unknown>) {
  const response = await identityRequest(action, body).catch(() => { throw unavailable(); });
  if (response.status >= 500) throw unavailable();
  return response;
}

/** The caller never learns whether the address was the right one. */
export async function sendSetupLink(email: string) {
  if (email !== await firstPerson()) return;
  const continueUrl = new URL(`/setup?for=${sealEmail(email)}`, process.env.DAYMARK_APP_URL).href;
  if (!(await ask("sendOobCode", { email, requestType: "EMAIL_SIGNIN", continueUrl, canHandleCodeInApp: true })).ok) throw unavailable();
}

/** Opens the first account with the code from the email, which also proves the address. */
export async function openFirstAccount(email: string, password: string, code: string) {
  if (email !== await firstPerson()) throw wrongEmail();
  const signedIn = await ask("signInWithEmailLink", { email, oobCode: code });
  if (!signedIn.ok) throw new SetupError(401, "This link has expired or was already used. Send yourself a new one.");
  const { idToken } = await signedIn.json().catch(() => ({}));
  if (typeof idToken !== "string") throw unavailable();
  const token = await tenantAuth().verifyIdToken(idToken, true).catch(() => { throw unavailable(); });
  if (token.email?.toLowerCase() !== email || !token.email_verified || token.firebase.tenant !== authConfiguration().tenantId) throw wrongEmail();
  const updated = await ask("update", { idToken, password, returnSecureToken: true });
  if (!updated.ok) throw new SetupError(400, "This password was not accepted. Choose a stronger one, with a new link.");
  return token.uid;
}

const sealKey = () => createHash("sha256").update("daymark.setup:" + process.env.DAYMARK_APP_SECRET).digest();

/** The link names the address so that the page can fill it in, but nobody reads it on the way. */
function sealEmail(email: string) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", sealKey(), iv);
  const sealed = Buffer.concat([cipher.update(email, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
}

export function openSealedEmail(value: unknown) {
  if (typeof value !== "string" || value.length > 1000) return "";
  try {
    const bytes = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", sealKey(), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch { return ""; }
}
