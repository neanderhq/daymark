"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { CalendarClock, CalendarX } from "lucide-react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

import { BookingWidget } from "./booking-widget";
import { notify } from "./notices";
import { send, words } from "./send";
import { Button, ErrorField, TextArea } from "./ui";

export type BookingMode = "idle" | "cancel" | "move" | "place";
type Authorization = { kind: "invitee"; token: string } | { kind: "host"; bookingId: string };

/** Move or cancel a meeting, for the host and for the guest. */
export function BookingActions({ authorization, username, eventSlug, durationMinutes, timezone, horizonDays, initial = "idle", also, onMove }: {
  authorization: Authorization;
  /** Empty when the times of this meeting are fixed. */
  username: string | null;
  eventSlug: string; durationMinutes: number; timezone: string; horizonDays: number | null;
  initial?: BookingMode;
  /** Who else is in it: guests of a poll, or people the guest brought. */ also?: "guests" | "brought";
  /** Opens the new times somewhere else instead of here. */ onMove?: () => void;
}) {
  const router = useRouter();
  const host = authorization.kind === "host";
  const [mode, setMode] = useState<BookingMode>(initial === "place" || (initial === "move" && !username) ? "idle" : initial);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const id = host ? `booking-${authorization.bookingId}` : "invitee-booking";

  async function cancel() {
    setPending(true); setError("");
    try {
      await send(`${host ? `/api/bookings/${authorization.bookingId}` : `/api/public/bookings/${authorization.token}`}/cancel`, "POST", { reason: reason.trim() || null }, "The meeting could not be cancelled. Try again.");
      setMode("idle");
      if (host) notify("Meeting cancelled.");
      router.refresh();
    } catch (failure) { setError(words(failure)); } finally { setPending(false); }
  }

  return <div data-booking-actions="">
    {mode !== "move" && <div>
      {username && <Button type="button" variant="secondary" onClick={() => onMove ? onMove() : setMode("move")}><CalendarClock aria-hidden />Move to another time</Button>}
      <Button type="button" variant="secondary" onClick={() => setMode("cancel")}><CalendarX aria-hidden />Cancel meeting</Button>
    </div>}
    {!username && <p>{host ? "The times of this meeting are fixed. To change the time, cancel it and send a new link." : "This meeting can’t be moved. To change the time, cancel it and ask the host for a new link."}</p>}
    {mode === "move" && username && <section aria-label="Choose a new time" data-move="">
      <BookingWidget username={username} eventSlug={eventSlug} durationMinutes={durationMinutes} questions={[]} horizonDays={horizonDays} idPrefix={id}
        reschedule={{ ...(host ? { bookingId: authorization.bookingId } : { token: authorization.token }), timezone, onRescheduled: () => { setMode("idle"); if (host) notify("Meeting moved."); router.refresh(); } }}
        aside={<div><Button type="button" variant="secondary" onClick={() => setMode("idle")}>Keep the current time</Button></div>} />
    </section>}
    <AlertDialog open={mode === "cancel"} onOpenChange={open => { if (!open && !pending) { setMode("idle"); setError(""); } }}>
      <AlertDialogContent data-motion="dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel this meeting?</AlertDialogTitle>
          <AlertDialogDescription>The time becomes free again. This cannot be undone.</AlertDialogDescription>
        </AlertDialogHeader>
        <TextArea id={`${id}-reason`} label="Reason" optional rows={3} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} hint={host ? also === "guests" ? "All guests can read it." : `The guest can read it.${also === "brought" ? " The people they brought can’t." : ""}` : "Only the host can read it."} />
        {error && <ErrorField>{error}</ErrorField>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep meeting</AlertDialogCancel>
          <Button type="button" data-destructive="" disabled={pending} onClick={() => void cancel()}>{pending ? "Cancelling…" : "Cancel meeting"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
