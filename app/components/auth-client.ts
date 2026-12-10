"use client";

import { getApps, initializeApp } from "firebase/app";
import { createUserWithEmailAndPassword, getAuth, inMemoryPersistence, setPersistence, signInWithEmailAndPassword, signOut, updateProfile } from "firebase/auth";

type Credentials = { email: string; password: string; name?: string; timezone?: string; deviceRecoveryId?: string };
type AuthResult = { error: { message: string; code?: string; replacementCount?: number; deviceRecoveryId?: string } | null };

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

async function authenticate(input: Credentials, create: boolean): Promise<AuthResult> {
  try {
    const browserId = await sessionBrowserId();
    const response = await fetch("/api/auth/managed", { cache: "no-store" });
    if (!response.ok) return { error: { message: "Sign-in is still being prepared. Try again shortly." } };
    const config = await response.json();
    const app = getApps().find(app => app.name === "daymark") ?? initializeApp(config, "daymark");
    const auth = getAuth(app); auth.tenantId = config.tenantId;
    await setPersistence(auth, inMemoryPersistence);
    if (config.emulatorUrl) {
      const { connectAuthEmulator } = await import("firebase/auth");
      if (!auth.emulatorConfig) connectAuthEmulator(auth, config.emulatorUrl, { disableWarnings: true });
    }
    const delayCookie = window.location.protocol === "https:" ? "__Host-daymark.signout-delay" : "daymark.signout-delay";
    // Firebase authentication timestamps only have whole-second precision.
    if (document.cookie.split("; ").includes(delayCookie + "=1")) {
      await new Promise(resolve => window.setTimeout(resolve, 1000));
    }
    const signed = await (create ? createUserWithEmailAndPassword : signInWithEmailAndPassword)(auth, input.email, input.password);
    try {
      if (create && input.name) await updateProfile(signed.user, { displayName: input.name });
      const uid = signed.user.uid;
      if (input.deviceRecoveryId) confirmedReplacement(uid, input.deviceRecoveryId);
      const recoveryId = create ? undefined : input.deviceRecoveryId ?? confirmedReplacement(uid);
      const result = await fetch("/api/auth/managed", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: await signed.user.getIdToken(create), name: input.name, deviceRecoveryId: recoveryId, browserId,
          timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC" }),
      });
      if (!result.ok && create) return recoveryAfterSignup();
      if (result.ok) {
        confirmedReplacement(uid, null);
        return { error: null };
      }
      const { error: message, code, replacementCount, deviceRecoveryId } = await result.json();
      if (code === "DEVICE_RECOVERY_EXPIRED" || code === "DEVICE_LIMIT" || code === "DEVICE_RECOVERY_UNUSABLE") {
        confirmedReplacement(uid, null);
      }
      return { error: { message, code, replacementCount, deviceRecoveryId } };
    } catch (error) {
      if (create) return recoveryAfterSignup();
      throw error;
    } finally { await signOut(auth); }
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = code === "auth/email-already-in-use" ? "An account already exists for that email address."
      : ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"].includes(code ?? "")
        ? "That email and password don’t match. Check them and try again."
        : "Sign-in could not complete. Try again shortly.";
    return { error: { message } };
  }
}

function recoveryAfterSignup() {
  return { error: { message: "Your account was created. Log in with the same email and password to finish setup." } };
}

export const authClient = {
  signUp: { email: (input: Credentials) => authenticate(input, true) },
  signIn: { email: (input: Credentials) => authenticate(input, false) },
  signOut: async () => {
    const response = await fetch("/api/auth/managed", { method: "DELETE" });
    if (!response.ok) throw new Error("Sign-out could not complete. Try again.");
  },
};
