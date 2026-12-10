"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient } from "../auth-client";
import { Button, ErrorField, Input } from "../ui";

function useClientReady() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready;
}

export function SignupForm() {
  const router = useRouter();
  const ready = useClientReady();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      const values = new FormData(event.currentTarget);
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const name = String(values.get("name")).trim();
      if (!name) {
        setError("Enter your name to create your account.");
        return;
      }
      const result = await authClient.signUp.email({
        name,
        email: String(values.get("email")).trim().toLowerCase(),
        password: String(values.get("password")),
        timezone,
      });
      if (result.error) {
        setError(result.error.message?.toLowerCase().includes("already exists") ? "An account already uses that email address." : result.error.message || "We couldn’t create your account. Please try again.");
        return;
      }
      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("We couldn’t create your account. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="form-stack" method="post" onSubmit={submit}>
      <Input name="name" label="Your name" autoComplete="name" maxLength={80} required />
      <Input name="email" label="Email address" type="email" autoComplete="email" maxLength={254} required />
      <Input name="password" label="Password" type="password" autoComplete="new-password" minLength={8} required hint="Use at least 8 characters." />
      {error && <ErrorField>{error}</ErrorField>}
      <Button type="submit" disabled={!ready || pending}>{pending ? "Creating your account…" : "Create account"}</Button>
      <p className="form-switch">Already have an account? <Link href="/login">Log in</Link></p>
    </form>
  );
}

export function LoginForm() {
  const router = useRouter();
  const ready = useClientReady();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [replacementCount, setReplacementCount] = useState(0);
  const recoveryId = useRef<string>(null);

  function clearRecovery() {
    recoveryId.current = null;
    setReplacementCount(0);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      const values = new FormData(event.currentTarget);
      const replaceDevice = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "replace-device";
      if (replaceDevice) recoveryId.current ??= crypto.randomUUID();
      const result = await authClient.signIn.email({
        email: String(values.get("email")).trim().toLowerCase(),
        password: String(values.get("password")),
        deviceRecoveryId: replaceDevice ? recoveryId.current ?? undefined : undefined,
      });
      if (result.error) {
        if (result.error.code === "DEVICE_RECOVERY_EXPIRED") {
          recoveryId.current = null;
          setReplacementCount(result.error.replacementCount ?? 1);
        } else if (result.error.code === "DEVICE_LIMIT") setReplacementCount(result.error.replacementCount ?? 1);
        else if (!replaceDevice) setReplacementCount(0);
        setError(result.error.message || "We couldn’t sign you in. Please try again.");
        return;
      }
      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("We couldn’t sign you in. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="form-stack" method="post" onSubmit={submit} onChange={clearRecovery}>
      <Input name="email" label="Email address" type="email" autoComplete="email" maxLength={254} required />
      <Input name="password" label="Password" type="password" autoComplete="current-password" required />
      {error && <ErrorField>{error}</ErrorField>}
      <Button type="submit" disabled={!ready || pending}>{pending ? "Signing in…" : "Log in"}</Button>
      {replacementCount > 0 && <Button type="submit" name="replace-device" variant="secondary" disabled={!ready || pending}>
        {replacementCount === 1 ? "Replace oldest session" : `Replace ${replacementCount} oldest sessions`}
      </Button>}
      <p className="form-switch">New to Daymark? <Link href="/signup">Create an account</Link></p>
    </form>
  );
}
