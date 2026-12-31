"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { send, words } from "../send";

/** On the guest's own page. Turned off, they still hear about every change. */
export function GuestReminders({ token, off, text }: { token: string; off: boolean; text: string }) {
  const router = useRouter(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function change() {
    if (busy) return;
    setBusy(true); setError("");
    try { await send(`/api/public/bookings/${token}/reminders`, "POST", { on: off }); router.refresh(); } catch (failure) { setError(words(failure)); } finally { setBusy(false); }
  }
  return <>
    <span role="status">{off ? "Reminders are off. You still get an email if something changes." : text}</span>{" "}
    <button type="button" data-link="" disabled={busy} onClick={() => void change()}>{off ? "Turn on reminders" : "Turn off reminders"}</button>
    {error && <p role="alert">{error}</p>}
  </>;
}
