"use client";

import { getApps, initializeApp } from "firebase/app";
import { createUserWithEmailAndPassword, getAuth, inMemoryPersistence, sendEmailVerification, setPersistence, signInWithEmailAndPassword, signOut, updatePassword, updateProfile, type Auth } from "firebase/auth";

type Credentials = { email: string; password: string; name?: string; timezone?: string; deviceRecoveryId?: string };
type AuthResult = { error: { message: string; code?: string; replacementCount?: number; deviceRecoveryId?: string } | null; notice?: string; /** The account is new and its workspace has no name yet. */ unnamed?: boolean };

const replacementKey = "daymark.confirmed-device-replacement";

function sessionBrowserId() {
  const secure = window.location.protocol === "https:";
  const key = secure ? "__Host-daymark.session-browser" : "daymark.session-browser";
  const browserCookie = () => document.cookie.split("; ").find(value => value.startsWith(key + "="))?.slice(key.length + 1);
  const readOrCreate = () => {
    const previous = browserCookie();
    const id = previous && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous)
      ? previous : window.crypto.randomUUID();
    document.cookie = `${key}=${id}; Path=/; SameSite=Strict; Max-Age=432000${secure ? "; Secure" : ""}`;
    if (browserCookie() !== id) throw new Error("Sign-in requires browser cookies.");
    return id;
  };
  // Initial sign-ins in separate tabs must agree before either gets a session cookie.
  return navigator.locks ? navigator.locks.request(key, readOrCreate) : readOrCreate();
}

function confirmedReplacement(uid: string, replacement?: string | null) {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(replacementKey) ?? "null") as { uid: string; id: string } | null;
    if (replacement) window.sessionStorage.setItem(replacementKey, JSON.stringify({ uid, id: replacement }));
    else if (replacement === null && saved?.uid === uid) window.sessionStorage.removeItem(replacementKey);
    else if (replacement === undefined && saved?.uid === uid) return saved.id;
  } catch {
    // The current exchange still works in browsers with tab storage disabled.
  }
}

const workspaceKey = "daymark.new-workspace";

/** The account only exists here after the first sign-in, so this browser keeps the name until then.
 *  Someone who signs in elsewhere first is asked for it. */
export function rememberWorkspace(email: string, name: string) {
  try { window.localStorage.setItem(workspaceKey, JSON.stringify({ email, name })); } catch { /* The name can be set later. */ }
}

function newWorkspace(email: string): string | undefined {
  try {
    const saved = JSON.parse(window.localStorage.getItem(workspaceKey) ?? "null") as { email: string; name: string } | null;
    return saved?.email === email ? saved.name : undefined;
  } catch { return undefined; }
}

async function openAuth(): Promise<Auth | null> {
  const response = await fetch("/api/auth/managed", { cache: "no-store" });
  if (!response.ok) return null;
  const config = await response.json();
  const app = getApps().find(app => app.name === "daymark") ?? initializeApp(config, "daymark");
  const auth = getAuth(app); auth.tenantId = config.tenantId;
  await setPersistence(auth, inMemoryPersistence);
  if (config.emulatorUrl) {
    const { connectAuthEmulator } = await import("firebase/auth");
    if (!auth.emulatorConfig) connectAuthEmulator(auth, config.emulatorUrl, { disableWarnings: true });
  }
  return auth;
}

async function changePassword({ email, current, next }: { email: string; current: string; next: string }): Promise<AuthResult> {
  let changed = false;
  try {
    const auth = await openAuth();
    if (!auth) return { error: { message: "Your password can’t be changed right now. Try again shortly." } };
    const signed = await signInWithEmailAndPassword(auth, email, current);
    try { await updatePassword(signed.user, next); changed = true; }
    finally { await signOut(auth); }
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    if (changed) return { error: { code: "SIGN_IN_AGAIN", message: "Your password is changed. Sign in again with the new one." } };
    return { error: { code, message: ["auth/invalid-credential", "auth/wrong-password"].includes(code)
      ? "That is not your current password."
      : code === "auth/weak-password" || code === "auth/password-does-not-meet-requirements" ? "Choose a stronger password."
        : code === "auth/too-many-requests" ? "Too many tries. Wait a few minutes, then try again."
          : "Your password could not be changed. Try again shortly." } };
  }
  // A new password ends every earlier session, this one included.
  const renewed = await authenticate({ email, password: next }, "login");
  return renewed.error ? { error: { code: "SIGN_IN_AGAIN", message: "Your password is changed. Sign in again with the new one." } } : { error: null };
}

async function authenticate(input: Credentials, action: "signup" | "login" | "resend"): Promise<AuthResult> {
  const create = action === "signup";
  try {
    const browserId = action === "login" ? await sessionBrowserId() : undefined;
    const auth = await openAuth();
    if (!auth) return { error: { message: "Sign-in is still being prepared. Try again shortly." } };
    const delayCookie = window.location.protocol === "https:" ? "__Host-daymark.signout-delay" : "daymark.signout-delay";
    // Firebase authentication timestamps only have whole-second precision.
    if (document.cookie.split("; ").includes(delayCookie + "=1")) {
      await new Promise(resolve => window.setTimeout(resolve, 1000));
    }
    const signed = await (create ? createUserWithEmailAndPassword : signInWithEmailAndPassword)(auth, input.email, input.password);
    try {
      if (action !== "login") {
        if (create && input.name) await updateProfile(signed.user, { displayName: input.name });
        if (signed.user.emailVerified) return { error: null, notice: "Your email address is verified. You can sign in." };
        await sendEmailVerification(signed.user);
        return { error: null, notice: "Check your email for a verification link, then sign in." };
      }
      const uid = signed.user.uid;
      if (input.deviceRecoveryId) confirmedReplacement(uid, input.deviceRecoveryId);
      const recoveryId = input.deviceRecoveryId ?? confirmedReplacement(uid);
      const result = await fetch("/api/auth/managed", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: await signed.user.getIdToken(), name: input.name, workspace: newWorkspace(input.email), deviceRecoveryId: recoveryId, browserId,
          timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC" }),
      });
      if (result.ok) {
        confirmedReplacement(uid, null);
        if (newWorkspace(input.email)) window.localStorage.removeItem(workspaceKey);
        return { error: null, unnamed: (await result.json().catch(() => null))?.unnamed === true };
      }
      const { error: message, code, replacementCount, deviceRecoveryId } = await result.json();
      if (code === "DEVICE_RECOVERY_EXPIRED" || code === "DEVICE_LIMIT" || code === "DEVICE_RECOVERY_UNUSABLE") {
        confirmedReplacement(uid, null);
      }
      return { error: { message, code, replacementCount, deviceRecoveryId } };
    } catch (error) {
      if (create) return { error: { message: "Your account was created. Use the sign-in page to request a verification email." } };
      throw error;
    } finally { await signOut(auth); }
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = code === "auth/email-already-in-use" ? "An account already exists for that email address."
      : ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"].includes(code ?? "")
        ? "That email and password don’t match. Check them and try again."
        : action === "resend" ? "The verification email could not be sent. Try again shortly."
          : "Sign-in could not complete. Try again shortly.";
    return { error: { message } };
  }
}

export const authClient = {
  signUp: { email: (input: Credentials) => authenticate(input, "signup") },
  signIn: { email: (input: Credentials) => authenticate(input, "login") },
  resendVerification: (input: Credentials) => authenticate(input, "resend"),
  changePassword,
  signOut: async () => {
    const response = await fetch("/api/auth/managed", { method: "DELETE" });
    if (!response.ok) throw new Error("Sign-out could not complete. Try again.");
  },
};
