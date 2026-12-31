"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { useBackGuard } from "./back-guard";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

// Ask before a link, the browser's Back button, a reload or closing the tab throws away what somebody typed.
export function LeaveGuard({ unsaved }: { unsaved: boolean }) {
  const router = useRouter();
  const [target, setTarget] = useState(""), [back, setBack] = useState(false);
  const guard = useBackGuard(unsaved, () => setBack(true));

  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    const hold = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.target === "_blank" || link.hasAttribute("download") || link.origin !== window.location.origin) return;
      if (link.pathname + link.search === window.location.pathname + window.location.search) return;
      event.preventDefault();
      event.stopPropagation();
      setTarget(link.pathname + link.search + link.hash);
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", hold, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", hold, true);
    };
  }, [unsaved]);

  return (
    <AlertDialog open={Boolean(target) || back} onOpenChange={open => { if (!open) { setTarget(""); setBack(false); guard.stay(); } }}>
      <AlertDialogContent data-motion="dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Discard what you typed?</AlertDialogTitle>
          <AlertDialogDescription>It has not been saved.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel autoFocus>Keep editing</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (!guard.leave()) router.push(target); }}>Discard</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
