import { createHash } from "node:crypto";
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth as firebaseAuth } from "firebase-admin/auth";
import { and, eq, gt } from "drizzle-orm";
import { getDb } from "./db";
import { session, user } from "./schema";
import { openOwnWorkspace } from "./workspaces";

export function authConfiguration() {
  const config = {
    apiKey: process.env.NEANDER_AUTH_API_KEY,
    authDomain: process.env.NEANDER_AUTH_DOMAIN,
    projectId: process.env.NEANDER_AUTH_PROJECT_ID,
    tenantId: process.env.NEANDER_AUTH_TENANT_ID,
  };
  if (Object.values(config).some(value => !value)) throw new Error("Managed sign-in is still being provisioned.");
  let emulatorUrl: string | undefined;
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    const origin = new URL(process.env.DAYMARK_APP_URL!);
    const emulator = new URL(process.env.DAYMARK_TEST_AUTH_EMULATOR_URL!);
    if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)
      || emulator.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(emulator.hostname)) {
      throw new Error("Auth emulators are limited to isolated loopback tests.");
    }
    emulatorUrl = emulator.origin;
  }
  return { ...config as { [K in keyof typeof config]: string }, emulatorUrl };
}

export function tenantAuth() {
  const config = authConfiguration();
  const app = getApps().find(app => app.name === "daymark") ?? initializeApp({
    projectId: config.projectId, credential: applicationDefault(),
  }, "daymark");
  return firebaseAuth(app).tenantManager().authForTenant(config.tenantId);
}

/** Google's sign-in service, asked as the browser would ask it. */
export function identityRequest(action: string, body: Record<string, unknown>) {
  const { apiKey, tenantId } = authConfiguration(), emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const host = "identitytoolkit.googleapis.com";
  return fetch(`${emulator ? `http://${emulator}/${host}` : `https://${host}`}/v1/accounts:${action}?key=${encodeURIComponent(apiKey)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, tenantId }),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
  });
}

export function sessionCookieName() {
  return "daymark." + authConfiguration().tenantId + ".session";
}

export function sessionCookie(headers: Headers) {
  return (headers.get("cookie") ?? "").split(";").map(value => value.trim())
    .find(value => value.startsWith(sessionCookieName() + "="))?.split("=").slice(1).join("=");
}

export function sessionId(cookie: string) {
  return createHash("sha256").update(cookie).digest("hex");
}

async function getSession({ headers }: { headers: Headers }) {
  if (!headers.get("cookie")) return null;
  const cookie = sessionCookie(headers);
  if (!cookie) return null;
  const [lease] = await getDb().select().from(session).where(and(eq(session.id, sessionId(cookie)), gt(session.expiresAt, new Date()))).limit(1);
  if (!lease) return null;
  try {
    const identity = await tenantAuth().getUser(lease.userId);
    if (identity.disabled || lease.createdAt.getTime() < Date.parse(identity.tokensValidAfterTime ?? "")) return null;
    const [profile] = await getDb().select().from(user).where(eq(user.id, identity.uid)).limit(1);
    // Somebody who left is out at once, on every page and every request.
    if (!profile || profile.deactivatedAt) return null;
    return { user: { ...profile, ...(profile.workspaceId ? { workspaceId: profile.workspaceId } : await openOwnWorkspace(profile)) }, session: lease };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "auth/user-not-found") return null;
    throw error;
  }
}

/** The signed-in admin of a request, or the answer for everybody else. */
export async function requireAdmin(request: Request) {
  const session = await getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in required." }, { status: 401 });
  if (session.user.role !== "admin") return Response.json({ error: "Only an admin can do this." }, { status: 403 });
  return session.user;
}

// Existing pages and domain routes share this authoritative native session reader.
export function getAuth() { return { api: { getSession } }; }
