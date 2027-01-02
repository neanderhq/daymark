"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { authClient } from "../auth-client";
import { send, words } from "../send";
import { AuthFrame, AuthMessage, PasswordField } from "../auth-frame";

function useClientReady() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready;
}

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const NewPassword = () => <PasswordField autoComplete="new-password" minLength={8} maxLength={128} aria-describedby="password-hint"><p data-auth-hint="" id="password-hint">Use at least 8 characters.</p></PasswordField>;
const signInLink = <Link data-action="secondary" href="/login">Sign in</Link>;

/** The first person of a new app. The link in the email proves that they published it. */
export function SetupForm({ email }: { email: string }) {
  const ready = useClientReady();
  const [code, setCode] = useState(""), [known, setKnown] = useState(email), [sentTo, setSentTo] = useState(""), [error, setError] = useState(""), [pending, setPending] = useState(false);
  useEffect(() => {
    const url = new URL(window.location.href), given = url.searchParams.get("oobCode");
    if (given) {
      window.history.replaceState(null, "", url.pathname);
      // The address no longer holds it, so this window keeps it for a reload.
      window.sessionStorage.setItem("setup", JSON.stringify({ code: given, email }));
      return setCode(given);
    }
    try {
      const kept = JSON.parse(window.sessionStorage.getItem("setup") ?? "null");
      if (kept?.code) { setCode(kept.code); setKnown(kept.email || ""); }
    } catch { /* Nothing useful is kept. */ }
  }, [email]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget), read = (name: string) => String(values.get(name) ?? "").trim();
    const address = read("email").toLowerCase(), password = String(values.get("password") ?? "");
    setPending(true); setError("");
    try {
      if (!code) { await send("/api/setup", "POST", { email: address }); setSentTo(address); return; }
      await send("/api/setup", "PUT", { email: address, code, workspace: read("workspace"), name: read("name"), password, timezone: browserZone() });
      window.sessionStorage.removeItem("setup");
      const signedIn = await authClient.signIn.email({ email: address, password }).catch(() => null);
      window.location.replace(signedIn && !signedIn.error ? "/dashboard" : "/login");
    } catch (failure) { setError(words(failure)); }
    finally { setPending(false); }
  }

  if (sentTo) return <AuthFrame title="Check your email" description={`If this app was published with ${sentTo}, a link is on its way. Open it to go on.`}>
    <button type="button" data-action="secondary" onClick={() => setSentTo("")}>Use another email address</button>
  </AuthFrame>;
  return <AuthFrame title="Set up your workspace" description={code ? "You become its first admin. Your colleagues join by invitation." : "First show that this app is yours. We’ll send a link to the email address you published it with in Neander."}>
    <form data-auth-form="" method="post" onSubmit={submit}>
      {code && <>
        <div data-auth-field=""><label htmlFor="workspace">Company or team</label><input id="workspace" name="workspace" autoComplete="organization" maxLength={80} required aria-describedby="workspace-hint" /><p data-auth-hint="" id="workspace-hint">You can change it later.</p></div>
        <div data-auth-field=""><label htmlFor="name">Your name</label><input id="name" name="name" autoComplete="name" maxLength={80} required /></div>
      </>}
      <div data-auth-field=""><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="username" maxLength={254} key={known} defaultValue={known} readOnly={!!code && !!known} required /></div>
      {code && <NewPassword />}
      {error && <AuthMessage>{error}</AuthMessage>}
      <button type="submit" data-action="primary" disabled={!ready || pending} aria-busy={pending}>{code ? pending ? "Setting up…" : "Create workspace" : pending ? "Sending…" : "Send the link"}</button>
      {code && error && <button type="button" data-action="secondary" disabled={pending} onClick={() => { window.sessionStorage.removeItem("setup"); setCode(""); setError(""); }}>Send a new link</button>}
    </form>
  </AuthFrame>;
}

type Invitation = { state: "open"; email: string; workspace: string; /** The address has an account already. */ account?: boolean; signedIn?: boolean; /** They are in this workspace already. */ here?: boolean } | { state: "used" | "ended"; workspace: string; invitedBy: string | null } | { state: "gone" };

export function JoinForm() {
  const [token, setToken] = useState<string | null>(null), [found, setFound] = useState<Invitation>(), [error, setError] = useState(""), [pending, setPending] = useState(false);
  useEffect(() => {
    const read = () => setToken(new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "");
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const look = useCallback(async () => {
    if (token === null) return;
    setError(""); setFound(undefined);
    try { setFound(token ? await send<Invitation>("/api/invitations", "POST", { token }, "The invitation could not be opened. Try again.") : { state: "gone" }); } catch (failure) { setError(words(failure)); }
  }, [token]);
  useEffect(() => { void look(); }, [look]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (found?.state !== "open") return;
    const values = new FormData(event.currentTarget), name = String(values.get("name")).trim();
    if (!name) return setError("Enter your name.");
    setPending(true); setError("");
    try {
      const joined = await authClient.join({ email: found.email, password: String(values.get("password")), name, invitation: token!, timezone: browserZone() });
      if (joined.error) { setError(joined.error.message); return; }
      window.location.replace("/dashboard");
    } catch { setError("There is no connection right now. Check it and try again."); }
    finally { setPending(false); }
  }

  if (!found) return error ? <AuthFrame title="Your invitation" description="It could not be opened."><AuthMessage>{error}</AuthMessage><button type="button" data-action="primary" onClick={() => void look()}>Try again</button></AuthFrame>
    : <AuthFrame title="Your invitation" description="Opening your link…">{null}</AuthFrame>;
  if (found.state === "gone") return <AuthFrame title="This invitation no longer works" description="It was cancelled, or the link is not complete. Ask the person who invited you for a new one." options={signInLink}>{null}</AuthFrame>;
  if (found.state !== "open") {
    const who = found.invitedBy ?? `an admin of ${found.workspace}`;
    return found.state === "used" ? <AuthFrame title="This invitation was already used" description={`If that was you, sign in. If not, ask ${who} for a new one.`} options={signInLink}>{null}</AuthFrame>
      : <AuthFrame title="This invitation has ended" description={`It worked for seven days. Ask ${who} to send it again.`} options={signInLink}>{null}</AuthFrame>;
  }
  if (found.account && !found.signedIn) return <LoginForm email={found.email} done={() => void look()} title={`Join ${found.workspace}`} description="You have an account here already. Sign in first, then decide." footer="Nothing changes until you say yes." />;
  if (found.account) return <MoveHere token={token!} workspace={found.workspace} here={!!found.here} />;
  return <AuthFrame title={`Join ${found.workspace}`} description="Set your hours and share a link people can use to book time with you.">
    <form data-auth-form="" method="post" onSubmit={submit}>
      <div data-auth-field=""><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="username" value={found.email} readOnly /></div>
      <div data-auth-field=""><label htmlFor="name">Your name</label><input id="name" name="name" autoComplete="name" maxLength={80} required /></div>
      <NewPassword />
      {error && <AuthMessage>{error}</AuthMessage>}
      <button type="submit" data-action="primary" disabled={pending} aria-busy={pending}>{pending ? "Joining…" : "Join"}</button>
    </form>
  </AuthFrame>;
}

/** Somebody with an account takes their work to another workspace. */
function MoveHere({ token, workspace, here }: { token: string; workspace: string; here: boolean }) {
  const [error, setError] = useState(""), [pending, setPending] = useState(false);
  if (here) return <AuthFrame title={`You are already in ${workspace}`} description="There is nothing left to do."><Link data-action="primary" href="/dashboard">Open the app</Link></AuthFrame>;
  async function join() {
    setPending(true); setError("");
    try { await send("/api/invitations/accept", "POST", { token }, "Joining did not work, and nothing changed. Try again."); window.location.replace("/dashboard"); }
    catch (failure) { setError(words(failure)); setPending(false); }
  }
  return <AuthFrame title={`Join ${workspace}?`} description="Your event types, bookings and links move with you and stay private.">
    <div data-auth-form="">
      <p data-auth-hint="">They then belong to {workspace}, and an admin there can hand them over if you leave. You leave the workspace you are in now, and what you share there ends.</p>
      {error && <AuthMessage>{error}</AuthMessage>}
      <button type="button" data-action="primary" disabled={pending} aria-busy={pending} onClick={() => void join()}>{pending ? "Joining…" : "Join"}</button>
      <Link data-action="secondary" href="/dashboard">Not now</Link>
    </div>
  </AuthFrame>;
}

/** Behind the link that a person gets who joined with a copied invitation. */
export function ConfirmEmail() {
  const [state, setState] = useState<"checking" | "done" | "gone" | "failed">("checking");
  const confirm = useCallback(async () => {
    setState("checking");
    try {
      const { ok } = await send<{ ok: boolean }>("/api/auth/confirm-email", "PUT", { token: new URLSearchParams(window.location.hash.slice(1)).get("token") });
      setState(ok ? "done" : "gone");
    } catch { setState("failed"); }
  }, []);
  useEffect(() => { void confirm(); }, [confirm]);
  if (state === "checking") return <AuthFrame title="Confirm your email address" description="One moment…">{null}</AuthFrame>;
  if (state === "failed") return <AuthFrame title="Confirm your email address" description="This did not work. Check your connection and try again."><button type="button" data-action="primary" onClick={() => void confirm()}>Try again</button></AuthFrame>;
  return state === "done" ? <AuthFrame title="Your address is confirmed" description="You now get emails about your meetings."><Link data-action="primary" href="/dashboard">Open the app</Link></AuthFrame>
    : <AuthFrame title="This link no longer works" description="A link works for one day. Send yourself a new one under Settings, then Profile."><Link data-action="primary" href="/settings/profile">Open settings</Link></AuthFrame>;
}

/** `next` is the page somebody wanted, for example from an email. An invitation brings its own address and goes on in the same place. */
export function LoginForm({ next = "/dashboard", email, done, title = "Welcome back", description = "Sign in to manage your hours and bookings.",
  footer = "Invited? Open the link in your email. No invitation yet? Ask an admin of your company." }: { next?: string; email?: string; done?: () => void; title?: string; description?: string; footer?: string }) {
  const router = useRouter();
  const ready = useClientReady();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [operation, setOperation] = useState("login");
  const [showResend, setShowResend] = useState(false);
  const [pending, setPending] = useState(false);
  const [replacementCount, setReplacementCount] = useState(0);
  const go = () => { if (done) return done(); router.replace(next); router.refresh(); };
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
      go();
    } catch {
      setError("We couldn’t sign you in. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  const busy = !ready || pending;
  return (
    <AuthFrame title={title} description={description} footer={footer}>
      <form data-auth-form="" method="post" onSubmit={submit} onChange={clearRecovery}>
        <div data-auth-field=""><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="username" maxLength={254} defaultValue={email} readOnly={!!email} required /></div>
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
