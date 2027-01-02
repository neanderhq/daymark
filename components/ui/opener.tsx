"use client"

import * as React from "react"

/** Remembers what had the keyboard before a window opened. A window that opens without a trigger of its own leaves the keyboard nowhere when it closes. */
export function Opener({ keep }: { keep: React.RefObject<HTMLElement | null> }) {
  // While it renders for the first time, because a field with autoFocus takes the keyboard right after.
  React.useState(() => {
    if (typeof document === "undefined") return
    const active = document.activeElement as HTMLElement | null, menu = active?.closest("[role=menu]")
    // The line of a menu is gone by then, so its button stands in.
    keep.current = menu ? document.getElementById(menu.getAttribute("aria-labelledby") ?? "") : active
  })
  return null
}

export function useBackToOpener(own?: (event: Event) => void) {
  const keep = React.useRef<HTMLElement>(null)
  const back = (event: Event) => {
    own?.(event)
    const at = document.activeElement
    if (event.defaultPrevented || !keep.current?.isConnected || keep.current === document.body) return
    event.preventDefault()
    // Something else may have taken the keyboard on purpose.
    if (!at || at === document.body) keep.current.focus()
  }
  return { keep, back }
}
