"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CircleCheck, Info } from "lucide-react";

const event = "app-notice";

/** Says shortly that something worked, for changes whose window has already closed. With "info": why nothing happened. */
export function notify(text: string, kind: "done" | "info" = "done") {
  window.dispatchEvent(new CustomEvent(event, { detail: { text, kind } }));
}

export function Notices() {
  const [notice, setNotice] = useState({ id: 0, text: "", kind: "done" });
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    const show = (change: Event) => setNotice(({ id }) => ({ id: id + 1, ...(change as CustomEvent<{ text: string; kind: string }>).detail }));
    window.addEventListener(event, show);
    return () => window.removeEventListener(event, show);
  }, []);
  useEffect(() => {
    if (!notice.text) return;
    const timer = setTimeout(() => setNotice(({ id }) => ({ id, text: "", kind: "done" })), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  return mounted && createPortal(<div data-notices="" role="status">{notice.text && <p key={notice.id}>{notice.kind === "info" ? <Info aria-hidden /> : <CircleCheck aria-hidden />}{notice.text}</p>}</div>, document.body);
}
