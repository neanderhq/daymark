"use client";

import { useState } from "react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { words } from "./send";
import { ErrorField } from "./ui";

/** Asks before something is taken away. It stays open while it runs and says so when it failed. */
export function Confirm({ open, title, description, action, keep = "Keep it", onConfirm, onClose }: {
  open: boolean; title: string; description: string; action: string; /** The button that changes nothing. */ keep?: string; onConfirm: () => Promise<unknown>; onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    setPending(true); setError("");
    try { await onConfirm(); onClose(); } catch (failure) { setError(words(failure)); } finally { setPending(false); }
  }
  return <AlertDialog open={open} onOpenChange={next => { if (!next && !pending) { setError(""); onClose(); } }}>
    <AlertDialogContent data-motion="dialog">
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <ErrorField>{error}</ErrorField>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending}>{keep}</AlertDialogCancel>
        <Button type="button" variant="destructive" disabled={pending} onClick={() => void run()}>{pending ? "One moment…" : action}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
