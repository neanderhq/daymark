"use client";
import { LoaderCircle } from "lucide-react";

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
  const ready = useClientReady();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      const values = new FormData(event.currentTarget);
      const name = String(values.get("name")).trim();
      if (!name) {
        setError("Enter your name to create your account.");
        return;
      }
      const result = await authClient.signUp.email({
        name,
        email: String(values.get("email")).trim().toLowerCase(),
        password: String(values.get("password")),
      });
      if (result.error) {
        setError(result.error.message?.toLowerCase().includes("already exists") ? "An account already uses that email address." : result.error.message || "We couldn’t create your account. Please try again.");
        return;
      }
      setNotice(result.notice ?? "");
    } catch {
      setError("We couldn’t create your account. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="form-stack" method="post" onSubmit={submit}>
      {notice ? <p role="status">{notice}</p> : <>
        <Input name="name" label="Your name" autoComplete="name" maxLength={80} required />
        <Input name="email" label="Email address" type="email" autoComplete="email" maxLength={254} required />
        <Input name="password" label="Password" type="password" autoComplete="new-password" minLength={8} required hint="Use at least 8 characters." />
        <Button type="submit" disabled={!ready || pending}>{pending ? "Creating your account…" : "Create account"}</Button>
      </>}
      {error && <ErrorField>{error}</ErrorField>}
      <div className="auth-alternatives"><Link className="auth-secondary" href="/login">Log in</Link></div>
    </form>
  );
}

export function LoginForm() {
  const router = useRouter();
  const ready = useClientReady();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [operation, setOperation] = useState("login");
  const [showResend, setShowResend] = useState(false);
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
    setNotice("");
    try {
      const values = new FormData(event.currentTarget);
      const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("name");
      const credentials = {
        email: String(values.get("email")).trim().toLowerCase(),
        password: String(values.get("password")),
      };
      setOperation(action || "login");
      if (action === "resend-verification") {
        const result = await authClient.resendVerification(credentials);
        if (result.error) setError(result.error.message);
        else setNotice(result.notice ?? "");
        return;
      }
      const replaceDevice = action === "replace-device";
      setShowResend(false);
      const result = await authClient.signIn.email({
        ...credentials, deviceRecoveryId: replaceDevice ? recoveryId.current ?? undefined : undefined,
      });
      if (result.error) {
        setShowResend(result.error.code === "EMAIL_VERIFICATION_REQUIRED");
        if (result.error.code === "DEVICE_RECOVERY_EXPIRED" || result.error.code === "DEVICE_LIMIT") {
          recoveryId.current = result.error.deviceRecoveryId ?? null;
          setReplacementCount(recoveryId.current ? result.error.replacementCount ?? 1 : 0);
        } else if (!replaceDevice || result.error.code === "DEVICE_RECOVERY_UNUSABLE") clearRecovery();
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
      {notice && <p role="status">{notice}</p>}
      <Button type="submit" disabled={!ready || pending}>{pending && operation === "login" ? <><LoaderCircle aria-hidden className="motion-safe:animate-spin" />Signing in…</> : "Log in"}</Button>
      {showResend && <Button type="submit" name="resend-verification" variant="secondary" disabled={!ready || pending}>{pending && operation === "resend-verification" ? <><LoaderCircle aria-hidden className="motion-safe:animate-spin" />Sending…</> : "Resend verification email"}</Button>}
      {replacementCount > 0 && <Button type="submit" name="replace-device" variant="secondary" disabled={!ready || pending}>
        {pending && operation === "replace-device" ? <><LoaderCircle aria-hidden className="motion-safe:animate-spin" />Replacing…</> : replacementCount === 1 ? "Replace oldest session" : `Replace ${replacementCount} oldest sessions`}
      </Button>}
      <div className="auth-alternatives"><Link className="auth-secondary" href="/signup">Create an account</Link></div>
    </form>
  );
}
