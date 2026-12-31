"use client";

import { useEffect, type ReactElement, type ReactNode } from "react";
import { Tooltip } from "radix-ui";

let typing = false;

/** Around the whole app, so that only the first of several hints waits. */
export function Tips({ children }: { children: ReactNode }) {
  useEffect(() => {
    const key = () => { typing = true; }, pointer = () => { typing = false; };
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", pointer, true);
    return () => { window.removeEventListener("keydown", key, true); window.removeEventListener("pointerdown", pointer, true); };
  }, []);
  return <Tooltip.Provider delayDuration={150} disableHoverableContent>{children}</Tooltip.Provider>;
}

/** The name of a button that only shows an icon, in the look of the side panel's hints. The button keeps its own aria-label. */
export function Tip({ label, side = "top", children }: { label: string; side?: "top" | "bottom" | "left" | "right"; children: ReactElement }) {
  return <Tooltip.Root>
    {/* Focus that comes back by itself, for example after a click in a menu, shows nothing. */}
    <Tooltip.Trigger asChild onFocus={event => { if (!typing || !event.currentTarget.matches(":focus-visible")) event.preventDefault(); }}>{children}</Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content data-side-hint="" side={side} sideOffset={6} collisionPadding={8}>{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>;
}
