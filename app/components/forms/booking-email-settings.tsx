"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { Switch } from "../../../components/ui/switch";
import { Button, ErrorField } from "../ui";

export function BookingEmailSettings({ configured, pending, enabled }: { configured: boolean; pending: number; enabled: boolean }) {
  const router = useRouter();
  const [wanted, setWanted] = useState(enabled);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function toggle(bookingEmails: boolean) {
    setWanted(bookingEmails); setError(""); setNotice("");
    try {
      const response = await fetch("/api/settings/booking-emails", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bookingEmails }) });
      if (!response.ok) throw new Error();
      setNotice("Saved");
    } catch {
      setWanted(!bookingEmails);
      setError("Your choice couldn’t be saved. Try again.");
    }
  }

  async function retry() {
    setSending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/settings/booking-emails", { method: "POST" });
      if (!response.ok) throw new Error();
      const { attempted } = await response.json() as { attempted: number };
      setNotice(attempted ? "Tried again." : "Nothing to send yet. Try again in a minute.");
      router.refresh();
    } catch {
      setError("The emails couldn’t be sent. Try again.");
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="integration-settings">
      <h2>Booking email</h2>
      {!configured && <p>Email isn’t set up yet. Guests can’t book from your public page and nobody gets a message.</p>}
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="booking-emails">Email me when somebody books, moves or cancels</label>
        <Switch id="booking-emails" checked={wanted} onCheckedChange={toggle} />
      </div>
      {configured && pending > 0 && (
        <><p>{pending} {pending === 1 ? "email is" : "emails are"} waiting to be sent.</p>
        <Button type="button" variant="secondary" onClick={retry} disabled={sending}>{sending ? "Sending…" : "Send now"}</Button></>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <ErrorField>{error}</ErrorField>}
    </section>
  );
}
