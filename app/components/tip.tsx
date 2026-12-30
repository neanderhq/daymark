"use client";

import type { ReactElement, ReactNode } from "react";
import { Tooltip } from "radix-ui";

/** Around the whole app, so that only the first of several hints waits. */
export function Tips({ children }: { children: ReactNode }) {
  return <Tooltip.Provider delayDuration={150} disableHoverableContent>{children}</Tooltip.Provider>;
}

/** The name of a button that only shows an icon, in the look of the side panel's hints. The button keeps its own aria-label. */
export function Tip({ label, side = "top", children }: { label: string; side?: "top" | "bottom" | "left" | "right"; children: ReactElement }) {
  return <Tooltip.Root>
    {/* Focus that comes back by itself, for example after a menu closes, shows nothing. */}
    <Tooltip.Trigger asChild onFocus={event => { if (!event.currentTarget.matches(":focus-visible")) event.preventDefault(); }}>{children}</Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content data-side-hint="" side={side} sideOffset={6} collisionPadding={8}>{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>;
}
