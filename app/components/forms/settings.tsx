"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { Eye, EyeOff, Monitor, Moon, Sun } from "lucide-react";
import { Input as PasswordInput } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { authClient } from "../auth-client";
import { ChoiceCards } from "../choice-cards";
import { Confirm } from "../confirm-action";
import { InitialsAvatar } from "../initials-avatar";
import { InlineText } from "../inline-text";
import { LeaveGuard } from "../leave-guard";
import { notify } from "../notices";
import { PictureSetting } from "../picture-setting";
import { send, words } from "../send";
import { SettingRow, SettingRows } from "../setting-row";
import { themeKey } from "../theme";
import { Tip } from "../tip";
import { Button, SearchSelect, Status } from "../ui";
import { zonesWith } from "../zones";
import { guestsSeePhoto } from "../../../server/public-pictures";

type Host = { id: string; name: string; email: string; timezone: string; username: string | null; image?: string; emailUnconfirmed: boolean };

/** The photo or the logo. Without storage it says who can help instead of offering a button that fails. */
function Picture({ address, storage, help, ...setting }: Omit<ComponentProps<typeof PictureSetting>, "onSave"> & { address: string; storage: boolean }) {
  const router = useRouter(), what = setting.label.toLowerCase();
  if (!storage) return <SettingRow id={setting.id} label={setting.label} help={`This app has no storage for pictures, so you can’t add a ${what} yet. Ask the person who runs this app in Neander to set it up.`}>
    <span data-picture={setting.photo ? "photo" : "logo"}>{setting.empty}</span></SettingRow>;
  return <PictureSetting {...setting} help={`${help} PNG, JPEG or WebP, up to 20 MB.`} onSave={async file => {
    const response = await fetch(address, file ? { method: "POST", body: file } : { method: "DELETE" }).catch(() => null);
    if (!response?.ok) throw new Error((await response?.json().catch(() => null))?.error ?? `The ${what} could not be saved. Try again.`);
    router.refresh();
  }} />;
}

export function GeneralSettings({ workspace, storage }: { workspace: { name: string; logo: string | null }; storage: boolean }) {
  const router = useRouter(), [unsaved, setUnsaved] = useState(false);
  return <SettingRows>
    <LeaveGuard unsaved={unsaved} />
    <InlineText id="workspace-name" label="Workspace name" help="Your company or team." value={workspace.name} maxLength={80} autoComplete="organization" onDirty={setUnsaved}
      onSave={async name => { await send("/api/workspace", "PATCH", { name }); router.refresh(); }} />
    <Picture id="logo" label="Logo" help="Guests see it while a booking page opens. Without one, the first letter of the name stands in for you." storage={storage} picture={workspace.logo} address="/api/workspace/logo"
      empty={<span aria-hidden="true">{[...workspace.name][0]?.toUpperCase()}</span>} />
  </SettingRows>;
}

export function ProfileSettings({ host, storage, origin, canEmail }: { host: Host; storage: boolean; origin: string; canEmail: boolean }) {
  const router = useRouter();
  const [unsaved, setUnsaved] = useState<Record<string, boolean>>({}), [zone, setZone] = useState(host.timezone), [problem, setProblem] = useState("");
  const dirty = (key: string) => (value: boolean) => setUnsaved(now => ({ ...now, [key]: value }));
  const save = async (change: Partial<Host>) => {
    await send("/api/profile", "PATCH", { name: host.name, email: host.email, timezone: host.timezone, ...change });
    router.refresh();
  };
  async function chooseZone(timezone: string) {
    const before = zone;
    setZone(timezone); setProblem("");
    try { await save({ timezone }); notify("Time zone saved."); } catch (error) { setZone(before); setProblem(words(error)); }
  }
  return <SettingRows>
    <LeaveGuard unsaved={Object.values(unsaved).some(Boolean)} />
    <Picture id="photo" label="Photo" help={host.image && !guestsSeePhoto(host.image) ? "Only you see this one. Choose a photo again to show it on your booking pages." : "Guests see it on your booking pages."} photo storage={storage} picture={host.image} address="/api/profile/photo" empty={<InitialsAvatar id={host.id} name={host.name} />} />
    <InlineText id="name" label="Name" help="Guests see it when they book." value={host.name} maxLength={80} autoComplete="name" onDirty={dirty("name")} onSave={name => save({ name })} />
    <InlineText id="link-name" label="Name in your links" help={host.username ? `Your pages start with ${origin}/${host.username}. Links you already shared stop working when you change it.` : `Not chosen yet. Your pages will start with ${origin}/ and this name.`} value={host.username ?? ""} maxLength={64} onDirty={dirty("link")}
      onSave={async username => { await send("/api/profile/link-name", "PUT", { username }); router.refresh(); }} />
    <OwnEmail email={host.email} unconfirmed={host.emailUnconfirmed} ready={canEmail} />
    <SettingRow id="zone" control="field" label="Time zone" help="Your hours and all times in this app use it. Meetings that are booked keep their moment." error={problem}>
      <SearchSelect id="zone" label="Time zone" value={zone} options={zonesWith(zone)} onChange={value => void chooseZone(value)} />
    </SettingRow>
  </SettingRows>;
}

/** Somebody who joined with a copied link shows here that the address is theirs. */
function OwnEmail({ email, unconfirmed, ready }: { email: string; unconfirmed: boolean; ready: boolean }) {
  const [sending, setSending] = useState(false), [sent, setSent] = useState(false), [problem, setProblem] = useState("");
  async function ask() {
    setSending(true); setProblem("");
    try { await send("/api/auth/confirm-email", "POST", undefined, "The email could not be sent. Try again shortly."); setSent(true); } catch (error) { setProblem(words(error)); } finally { setSending(false); }
  }
  const open = unconfirmed && ready;
  return <SettingRow id="email" label="Email" error={problem} help={!open ? "You sign in with this address, so it can’t be changed here." : sent ? "Open the link in the email to confirm this address." : "Confirm this address, so you get emails about your meetings."}>
    <div data-inline="">{email}{open && <Button type="button" variant="secondary" disabled={sending || sent} onClick={() => void ask()}>{sent ? "Link sent" : sending ? "Sending…" : "Confirm address"}</Button>}</div>
  </SettingRow>;
}

/** Hidden again on each visit. */
function Secret(props: ComponentProps<"input">) {
  const [shown, setShown] = useState(false), Icon = shown ? EyeOff : Eye;
  return <div data-secret="">
    <PasswordInput {...props} type={shown ? "text" : "password"} autoCapitalize="none" spellCheck={false} />
    <Tip label={shown ? "Hide password" : "Show password"}><button type="button" aria-controls={props.id} aria-label={shown ? "Hide password" : "Show password"} onClick={() => setShown(!shown)}><Icon aria-hidden /></button></Tip>
  </div>;
}

export function PasswordSettings({ email }: { email: string }) {
  const form = useRef<HTMLFormElement>(null);
  const [error, setError] = useState(""), [pending, setPending] = useState(false), [typed, setTyped] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setError(""); setPending(true);
    try {
      const result = await authClient.changePassword({ email, current: String(values.get("current")), next: String(values.get("next")) });
      if (result.error) return setError(result.error.message);
      form.current?.reset(); setTyped(false); notify("Your password is changed.");
    } catch { setError("There is no connection right now. Check it and try again."); } finally { setPending(false); }
  }
  return <form ref={form} data-panel="" data-setting-rows="" method="post" onSubmit={submit} onChange={event => setTyped([...new FormData(event.currentTarget)].some(([name, value]) => name !== "email" && !!value))}>
    <LeaveGuard unsaved={typed} />
    <input type="email" name="email" autoComplete="username" value={email} readOnly hidden />
    <SettingRow id="current" control="field" label="Current password"><Secret id="current" name="current" autoComplete="current-password" required /></SettingRow>
    <SettingRow id="next" control="field" label="New password" help="At least 8 characters."><Secret id="next" name="next" autoComplete="new-password" minLength={8} maxLength={128} aria-describedby="next-help" required /></SettingRow>
    <div data-setting-foot="">{error && <p role="alert">{error}</p>}<Button type="submit" disabled={pending}>{pending ? "Saving…" : "Change password"}</Button></div>
  </form>;
}

const looks = [
  { value: "system", label: "System", note: "Like this device", icon: Monitor },
  { value: "light", label: "Light", note: "Always light", icon: Sun },
  { value: "dark", label: "Dark", note: "Always dark", icon: Moon },
];

export function AppearanceSettings() {
  const [look, setLook] = useState("");
  // The menu at the person's name changes it too, and so does another window.
  useEffect(() => {
    const read = () => { try { setLook(localStorage.getItem(themeKey) ?? "system"); } catch { setLook(now => now || "system"); } };
    read();
    const page = new MutationObserver(read);
    page.observe(document.documentElement, { attributeFilter: ["class"] });
    window.addEventListener("storage", read);
    return () => { page.disconnect(); window.removeEventListener("storage", read); };
  }, []);
  function choose(next: string) {
    setLook(next);
    try { if (next === "system") localStorage.removeItem(themeKey); else localStorage.setItem(themeKey, next); } catch { /* It then lasts until the page closes. */ }
    document.documentElement.classList.toggle("dark", next === "system" ? matchMedia("(prefers-color-scheme: dark)").matches : next === "dark");
  }
  return <SettingRows><SettingRow id="look" control="wide" label="Colors"><ChoiceCards legend="Colors" options={looks} value={look} onChange={choose} /></SettingRow></SettingRows>;
}

export function NotificationSettings({ enabled, reminders, team, ready, unconfirmed }: { enabled: boolean; reminders: boolean; team: boolean; ready: boolean; unconfirmed: boolean }) {
  const router = useRouter(), [on, setOn] = useState({ bookingEmails: enabled, reminderEmails: reminders, teamEmails: team }), [problem, setProblem] = useState<Partial<Record<keyof typeof on, string>>>({});
  async function change(key: keyof typeof on, next: boolean) {
    setOn(now => ({ ...now, [key]: next })); setProblem({});
    try { await send("/api/settings/booking-emails", "PATCH", { [key]: next }); notify("Saved."); router.refresh(); } catch (error) { setOn(now => ({ ...now, [key]: !next })); setProblem({ [key]: words(error) }); }
  }
  const later = !ready ? " This app can’t send emails yet, so nothing arrives for now." : unconfirmed ? " Confirm your email address under Profile first." : "";
  const row = (key: keyof typeof on, id: string, label: string, help: string) => <SettingRow id={id} control="switch" label={label} error={problem[key]} help={help + later}>
    <Switch id={id} aria-describedby={`${id}-help`} checked={on[key]} onCheckedChange={next => void change(key, next)} />
  </SettingRow>;
  return <SettingRows>
    {row("bookingEmails", "booking-emails", "Meetings", "Email me when somebody books, moves or cancels.")}
    {row("reminderEmails", "reminder-emails", "Reminders", "Email me before a meeting, when its event type reminds me too.")}
    {row("teamEmails", "team-emails", "Team", "Email me when a colleague shares bookings with me, or when I get the work of somebody who left.")}
  </SettingRows>;
}

export function EmailSettings({ ready, waiting }: { ready: boolean; waiting: number }) {
  const router = useRouter();
  const [sending, setSending] = useState(false), [problem, setProblem] = useState("");
  async function retry() {
    setSending(true); setProblem("");
    try {
      const { attempted } = await send<{ attempted: number }>("/api/settings/booking-emails", "POST", undefined, "The emails could not be sent. Try again.");
      notify(attempted ? "Tried again." : "They are already on their way. Look again in a minute."); router.refresh();
    } catch (error) { setProblem(words(error)); } finally { setSending(false); }
  }
  return <SettingRows>
    <SettingRow id="sending" label="Sending" help={ready ? "Guests get their booking and every change by email." : "Guests can book, but nobody gets an email about it. Event types that ask for an email code, and votes in polls, have to wait. Ask the person who runs this app to set up email."}>
      <Status tone={ready ? "success" : "warning"}>{ready ? "Works" : "Not set up"}</Status></SettingRow>
    {ready && <SettingRow id="waiting" label="Waiting emails" error={problem} help={waiting ? "The app tries again by itself." : "Everything is sent."}>
      {waiting ? <Button type="button" variant="secondary" disabled={sending} onClick={() => void retry()}>{sending ? "Sending…" : `Send ${waiting} now`}</Button> : "None"}</SettingRow>}
  </SettingRows>;
}

const answers: Record<string, string> = {
  denied: "You did not allow access in Google, so nothing changed.",
  invalid: "That took too long. Connect again.",
  unavailable: "Google Calendar could not be connected. Try again.",
};

export function CalendarSettings({ configured, connected, reconnect, result }: { configured: boolean; connected: boolean; reconnect: boolean; result?: string }) {
  const router = useRouter(), [leaving, setLeaving] = useState(false);
  return <SettingRows>
    <SettingRow id="google" label="Google Calendar" error={result && Object.hasOwn(answers, result) ? answers[result] : undefined}
      help={!configured ? "It isn’t set up in this app yet. Until then, block busy times yourself on the Availability page." : reconnect ? "Google no longer lets this app in. Connect again, or nobody can book." : "Times when your main calendar is busy are not offered to guests. This app only reads it and never writes to it."}>
      <div data-inline="">
        {!configured ? <Status tone="neutral">Not set up</Status> : <>
          {connected && <Status tone={reconnect ? "warning" : "success"}>{reconnect ? "Disconnected" : "Connected"}</Status>}
          {(!connected || reconnect) && <form action="/api/settings/google-calendar" method="post"><Button type="submit" variant="secondary">{reconnect ? "Connect again" : "Connect"}</Button></form>}
        </>}
        {connected && <Button type="button" variant="secondary" onClick={() => setLeaving(true)}>Disconnect</Button>}
      </div>
    </SettingRow>
    <Confirm open={leaving} title="Disconnect Google Calendar?" description="Guests can then book times when your calendar is busy." action="Disconnect" onClose={() => setLeaving(false)}
      onConfirm={async () => { await send("/api/settings/google-calendar", "DELETE"); notify("Google Calendar is disconnected."); router.replace("/settings/calendar"); router.refresh(); }} />
  </SettingRows>;
}
