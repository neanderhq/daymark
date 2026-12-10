"use client";

import { getApps, initializeApp } from "firebase/app";
import { createUserWithEmailAndPassword, getAuth, inMemoryPersistence, setPersistence, signInWithEmailAndPassword, signOut, updateProfile } from "firebase/auth";

type Credentials = { email: string; password: string; name?: string; timezone?: string; deviceRecoveryId?: string };
type AuthResult = { error: { message: string; code?: string; replacementCount?: number; deviceRecoveryId?: string } | null };

async function authenticate(input: Credentials, create: boolean): Promise<AuthResult> {
  try {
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
    const signed = await (create ? createUserWithEmailAndPassword : signInWithEmailAndPassword)(auth, input.email, input.password);
    try {
      if (create && input.name) await updateProfile(signed.user, { displayName: input.name });
      const result = await fetch("/api/auth/managed", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: await signed.user.getIdToken(create), name: input.name, deviceRecoveryId: input.deviceRecoveryId,
          timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC" }),
      });
      if (!result.ok && create) return recoveryAfterSignup();
      if (result.ok) return { error: null };
      const { error: message, code, replacementCount, deviceRecoveryId } = await result.json();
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
