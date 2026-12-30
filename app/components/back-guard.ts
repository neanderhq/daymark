"use client";

import { useEffect, useRef } from "react";

// The browser's Back button must not throw away what somebody typed. While a guard is on, Back returns to where it was
// and asks. The layout's backScript has to be there. Only the guard that came last asks, for example a window over a page that is not saved either.
type Guard = { ask: () => void; step: number };
const guards: Guard[] = [];
let returning = false, at = 0;
const place = () => (window as { navigation?: { currentEntry?: { index: number } } }).navigation?.currentEntry?.index;

function onPop(event: PopStateEvent) {
  // This is the way back to the place that was kept. The page never left it.
  if (returning) { returning = false; event.stopImmediatePropagation(); return; }
  const guard = guards.at(-1);
  if (!guard) return;
  event.stopImmediatePropagation();
  guard.step = (place() ?? at - 1) - at || -1;
  returning = true;
  window.history.go(-guard.step);
  guard.ask();
}

/** `ask` opens the question. The answer calls `leave` to go where Back wanted to go, or `stay`. `leave` says whether it goes. */
export function useBackGuard(active: boolean, ask: () => void) {
  const latest = useRef(ask), own = useRef<Guard>(null);
  useEffect(() => { latest.current = ask; });
  useEffect(() => {
    if (!active) return;
    (window as { askBeforeBack?: typeof onPop }).askBeforeBack = onPop;
    const guard = own.current = { ask: () => latest.current(), step: 0 };
    guards.push(guard);
    at = place() ?? 0;
    return () => { const index = guards.indexOf(guard); if (index >= 0) guards.splice(index, 1); };
  }, [active]);
  return {
    stay: () => { if (own.current) own.current.step = 0; },
    leave: () => {
      const guard = own.current;
      if (!guard?.step) return false;
      const index = guards.indexOf(guard);
      if (index >= 0) guards.splice(index, 1);
      window.history.go(guard.step);
      return true;
    },
  };
}
