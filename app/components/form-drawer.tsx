"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useBackGuard } from "./back-guard";
import { RecordDrawer } from "./record-drawer";
import { SendError, words } from "./send";
import { Button, ErrorField } from "./ui";

/** Sends one form at a time and keeps what went wrong, with the field it belongs to. */
export function useSave(run: () => Promise<unknown>) {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ text: string; field?: string }>();
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (saving) return;
    setSaving(true); setProblem(undefined);
    try { await run(); } catch (error) { setProblem({ text: words(error), field: error instanceof SendError ? error.field : undefined }); } finally { setSaving(false); }
  }
  return { saving, submit, problem, clear: () => setProblem(undefined), errorFor: (field: string) => problem?.field === field ? problem.text : undefined };
}
export type Save = ReturnType<typeof useSave>;

/** Shows what was saved elsewhere, once the page hears of it. Changes that are not saved yet stay. */
export function useNewer(saved: unknown, unsaved: boolean, take: () => void) {
  const now = JSON.stringify(saved), last = useRef(now);
  useEffect(() => {
    if (last.current === now) return;
    last.current = now;
    if (!unsaved) take();
  });
}

/** The last line of a panel that is saved as a whole. */
export function SaveFoot(props: Parameters<typeof SaveWords>[0]) {
  return <div data-setting-foot=""><SaveWords {...props} /></div>;
}

export function SaveWords({ save, unsaved, ready = unsaved, action }: { save: Save; unsaved: boolean; /** When saving makes sense without a change. */ ready?: boolean; action: string }) {
  return <>
    {save.problem ? <p role="alert">{save.problem.text}</p> : unsaved && <p>You have changes that are not saved.</p>}
    <Button type="submit" disabled={save.saving || !ready}>{save.saving ? "Saving…" : action}</Button>
  </>;
}

function useWarn(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
}

/** Brings the cursor to the field that has to change, so nobody has to look for it. */
function useProblemField(field?: string) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (field) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); }, [field]);
  return form;
}

/** A longer form over the page it belongs to. Fields that show their own error are named in `shown`. */
export function FormDrawer({ open, close, title, save, unsaved, action, pending = "Saving…", shown = [], children }: {
  open: boolean; close: () => void; title: string; save: Save; unsaved: boolean; action: string; pending?: string; shown?: string[]; children: ReactNode;
}) {
  const id = useId(), error = useRef<HTMLDivElement>(null);
  const general = save.problem && !(save.problem.field && shown.includes(save.problem.field)) ? save.problem.text : "";
  useWarn(open && unsaved);
  const form = useProblemField(save.saving ? undefined : save.problem?.field);
  useEffect(() => { if (general) error.current?.scrollIntoView({ block: "nearest" }); }, [general]);
  return <RecordDrawer open={open} close={close} title={title} unsaved={unsaved} saving={save.saving} footer={<>
    <Button type="submit" form={id} disabled={save.saving}>{save.saving ? pending : action}</Button>
  </>}>
    <form ref={form} id={id} data-form="" onSubmit={save.submit}>
      {children}
      <div ref={error}>{general && <ErrorField>{general}</ErrorField>}</div>
    </form>
  </RecordDrawer>;
}

/** One to three fields in a small window. */
export function FormWindow({ open, close, title, description, save, unsaved, action, pending = "Saving…", shown = [], only = false, children }: Parameters<typeof FormDrawer>[0] & { description?: string; /** Nothing is left to cancel. */ only?: boolean }) {
  const [asking, setAsking] = useState(false);
  const general = save.problem && !(save.problem.field && shown.includes(save.problem.field)) ? save.problem.text : "";
  useWarn(open && unsaved);
  const form = useProblemField(save.saving ? undefined : save.problem?.field);
  const leave = () => { if (!save.saving) { if (unsaved) setAsking(true); else close(); } };
  const back = useBackGuard(open && (unsaved || save.saving), leave);
  return <Dialog open={open} onOpenChange={next => { if (!next) leave(); }}>
    <DialogContent data-motion="dialog" {...(description ? {} : { "aria-describedby": undefined })}>
      <DialogHeader><DialogTitle>{title}</DialogTitle>{description && <DialogDescription>{description}</DialogDescription>}</DialogHeader>
      <form ref={form} data-form="" onSubmit={save.submit}>
        {children}
        {general && <ErrorField>{general}</ErrorField>}
        <DialogFooter>
          {!only && <Button type="button" variant="secondary" disabled={save.saving} onClick={leave}>Cancel</Button>}
          <Button type="submit" disabled={save.saving}>{save.saving ? pending : action}</Button>
        </DialogFooter>
      </form>
      <AlertDialog open={asking} onOpenChange={next => { setAsking(next); if (!next) back.stay(); }}>
        <AlertDialogContent data-motion="dialog">
          <AlertDialogHeader><AlertDialogTitle>Discard what you typed?</AlertDialogTitle><AlertDialogDescription>It has not been saved.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel autoFocus>Keep editing</AlertDialogCancel><AlertDialogAction onClick={() => { close(); back.leave(); }}>Discard</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DialogContent>
  </Dialog>;
}
