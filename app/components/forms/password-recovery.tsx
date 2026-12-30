"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "../auth-client";
import { AuthFrame, AuthMessage, PasswordField } from "../auth-frame";
import { NameWorkspace } from "./auth-forms";

const offline = "We couldn’t connect. Check your connection and try again.";
const waitSeconds = 60;

async function send(method: "POST" | "PUT", body: object) {
  const response = await fetch("/api/auth/password-reset", {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  return { ok: response.ok, ...result } as { ok: boolean; error?: string; code?: string; email?: string };
}

export function ForgotPassword({ available }: { available: boolean }) {
  const [sentTo, setSentTo] = useState("");
  const [wait, setWait] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!wait) return;
    const timer = window.setTimeout(() => setWait(wait - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  async function request(email: string) {
    setBusy(true); setError("");
    try {
      const result = await send("POST", { email });
      if (!result.ok) { setError(result.error ?? offline); return; }
      setSentTo(email); setWait(waitSeconds);
    } catch { setError(offline); }
    finally { setBusy(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void request(String(new FormData(event.currentTarget).get("email")).trim());
  }

  const back = <Link data-action="secondary" href="/login">Back to sign in</Link>;
  if (!available) {
    return <AuthFrame title="Forgot your password?" description="This app can’t send email yet, so it can’t send you a link. Ask whoever set it up for help." options={back}>{null}</AuthFrame>;
  }
  if (sentTo) {
    return (
      <AuthFrame title="Check your email" description={`If ${sentTo} has an account, a link to choose a new password is on its way. It works for 30 minutes.`} options={back}>
        <div data-auth-form="">
          {error && <AuthMessage>{error}</AuthMessage>}
          <button type="button" data-action="primary" disabled={busy || wait > 0} onClick={() => request(sentTo)}>
            {busy ? "Sending…" : wait > 0 ? `Send again in ${wait} s` : "Send again"}
          </button>
          <button type="button" data-action="secondary" onClick={() => { setSentTo(""); setWait(0); setError(""); }}>Use another email address</button>
        </div>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title="Forgot your password?" description="Enter your email address and we’ll send you a link to choose a new one." options={back}>
      <form data-auth-form="" method="post" onSubmit={submit}>
        <div data-auth-field=""><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="username" maxLength={254} required /></div>
        {error && <AuthMessage>{error}</AuthMessage>}
        <button type="submit" data-action="primary" disabled={busy} aria-busy={busy}>{busy ? "Sending…" : "Send the link"}</button>
      </form>
    </AuthFrame>
  );
}

export function ResetPassword() {
  const router = useRouter();
  // null until the link is read, empty when it carries no token.
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const [naming, setNaming] = useState(false);
  const go = () => { router.replace("/dashboard"); router.refresh(); };

  useEffect(() => {
    function readLink() {
      const supplied = new URLSearchParams(window.location.hash.slice(1)).get("token");
      if (supplied) window.history.replaceState(null, "", window.location.pathname);
      setToken((current) => supplied ?? current ?? "");
    }
    readLink();
    window.addEventListener("hashchange", readLink);
    return () => window.removeEventListener("hashchange", readLink);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = String(new FormData(event.currentTarget).get("password"));
    setBusy(true); setError("");
    try {
      const result = await send("PUT", { token, password });
      if (!result.ok) {
        if (result.code === "INVALID_LINK") setToken("");
        else setError(result.error ?? offline);
        return;
      }
      const signedIn = await authClient.signIn.email({ email: result.email!, password }).catch(() => null);
      if (!signedIn || signedIn.error) { setChanged(true); return; }
      if (signedIn.unnamed) setNaming(true); else go();
    } catch { setError(offline); }
    finally { setBusy(false); }
  }

  if (naming) return <NameWorkspace done={go} />;
  if (token === null) return <AuthFrame title="Choose a new password" description="Checking your link…">{null}</AuthFrame>;
  if (changed) {
    return <AuthFrame title="Your password is changed" description="Sign in with your new password."><Link data-action="primary" href="/login">Sign in</Link></AuthFrame>;
  }
  if (!token) {
    return (
      <AuthFrame title="This link no longer works" description="A link works once, for 30 minutes. Ask for a new one and use the newest email."
        options={<Link data-action="secondary" href="/login">Back to sign in</Link>}>
        <Link data-action="primary" href="/forgot-password">Send a new link</Link>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title="Choose a new password" description="You’ll be signed in here and signed out on every other device.">
      <form data-auth-form="" method="post" onSubmit={submit}>
        <PasswordField label="New password" autoComplete="new-password" minLength={8} maxLength={128} aria-describedby="password-hint"><p data-auth-hint="" id="password-hint">Use at least 8 characters.</p></PasswordField>
        {error && <AuthMessage>{error}</AuthMessage>}
        <button type="submit" data-action="primary" disabled={busy} aria-busy={busy}>{busy ? "Saving…" : "Save and sign in"}</button>
      </form>
    </AuthFrame>
  );
}
