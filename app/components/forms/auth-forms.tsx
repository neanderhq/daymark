"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient, rememberWorkspace } from "../auth-client";
import { send, words } from "../send";
import { AuthFrame, AuthMessage, PasswordField } from "../auth-frame";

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
      rememberWorkspace(String(values.get("email")).trim().toLowerCase(), String(values.get("workspace")).trim());
      setNotice(result.notice ?? "");
    } catch {
      setError("We couldn’t create your account. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <AuthFrame title={notice ? "Check your email" : "Create your account"} description={notice ? "One step left before you can sign in." : "Set your hours and share a link people can use to book time with you."}
      options={<Link data-action="secondary" href="/login">Sign in</Link>}>
      <form data-auth-form="" method="post" onSubmit={submit}>
        {notice ? <AuthMessage kind="notice">{notice}</AuthMessage> : <>
          <div data-auth-field=""><label htmlFor="name">Your name</label><input id="name" name="name" autoComplete="name" maxLength={80} required /></div>
          <div data-auth-field=""><label htmlFor="workspace">Workspace name</label><input id="workspace" name="workspace" autoComplete="organization" maxLength={80} required aria-describedby="workspace-hint" /><p data-auth-hint="" id="workspace-hint">Your company or team. You can change it later.</p></div>
          <div data-auth-field=""><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="username" maxLength={254} required /></div>
          <PasswordField autoComplete="new-password" minLength={8} maxLength={128} aria-describedby="password-hint"><p data-auth-hint="" id="password-hint">Use at least 8 characters.</p></PasswordField>
          {error && <AuthMessage>{error}</AuthMessage>}
          <button type="submit" data-action="primary" disabled={!ready || pending} aria-busy={pending}>{pending ? "Creating your account…" : "Create account"}</button>
        </>}
      </form>
    </AuthFrame>
  );
}

/** Asked once, when the name from the sign-up did not reach this browser. */
export function NameWorkspace({ done }: { done: () => void }) {
  const [error, setError] = useState(""), [pending, setPending] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true); setError("");
    try {
      await send("/api/workspace", "PATCH", { name: String(new FormData(event.currentTarget).get("workspace")).trim() });
      done();
    } catch (failure) { setError(words(failure)); setPending(false); }
  }
  return <AuthFrame title="Name your workspace" description="It stands at the top of the side panel. You can change it later." options={<button type="button" data-action="secondary" onClick={done}>Not now</button>}>
    <form data-auth-form="" method="post" onSubmit={submit}>
      <div data-auth-field=""><label htmlFor="workspace">Workspace name</label><input id="workspace" name="workspace" autoComplete="organization" maxLength={80} required autoFocus aria-describedby="workspace-hint" /><p data-auth-hint="" id="workspace-hint">Your company or team.</p></div>
      {error && <AuthMessage>{error}</AuthMessage>}
      <button type="submit" data-action="primary" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : "Save name"}</button>
    </form>
  </AuthFrame>;
}

/** `next` is the page somebody wanted, for example from an email. */
export function LoginForm({ next = "/dashboard" }: { next?: string }) {
  const router = useRouter();
  const ready = useClientReady();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [operation, setOperation] = useState("login");
  const [showResend, setShowResend] = useState(false);
  const [pending, setPending] = useState(false);
  const [replacementCount, setReplacementCount] = useState(0);
  const [naming, setNaming] = useState(false);
  const go = () => { router.replace(next); router.refresh(); };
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
      if (result.unnamed) return setNaming(true);
      go();
    } catch {
      setError("We couldn’t sign you in. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  const busy = !ready || pending;
  if (naming) return <NameWorkspace done={go} />;
  return (
    <AuthFrame title="Welcome back" description="Sign in to manage your hours and bookings."
      options={<Link data-action="secondary" href="/signup">Create an account</Link>}>
      <form data-auth-form="" method="post" onSubmit={submit} onChange={clearRecovery}>
        <div data-auth-field=""><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="username" maxLength={254} required /></div>
        <PasswordField autoComplete="current-password"><Link data-auth-link="" href="/forgot-password">Forgot password?</Link></PasswordField>
        {error && <AuthMessage>{error}</AuthMessage>}
        {notice && <AuthMessage kind="notice">{notice}</AuthMessage>}
        <button type="submit" data-action="primary" disabled={busy} aria-busy={pending && operation === "login"}>{pending && operation === "login" ? "Signing in…" : "Sign in"}</button>
        {showResend && <button type="submit" name="resend-verification" data-action="secondary" disabled={busy}>{pending && operation === "resend-verification" ? "Sending…" : "Send the verification email again"}</button>}
        {replacementCount > 0 && <button type="submit" name="replace-device" data-action="secondary" disabled={busy}>
          {pending && operation === "replace-device" ? "Replacing…" : replacementCount === 1 ? "Replace oldest session" : `Replace ${replacementCount} oldest sessions`}
        </button>}
      </form>
    </AuthFrame>
  );
}
