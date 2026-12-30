"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CircleCheck } from "lucide-react";

const event = "app-notice";

/** Says shortly that something worked, for changes whose window has already closed. */
export function notify(text: string) {
  window.dispatchEvent(new CustomEvent(event, { detail: text }));
}

export function Notices() {
  const [notice, setNotice] = useState({ id: 0, text: "" });
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    const show = (change: Event) => setNotice(({ id }) => ({ id: id + 1, text: (change as CustomEvent<string>).detail }));
    window.addEventListener(event, show);
    return () => window.removeEventListener(event, show);
  }, []);
  useEffect(() => {
    if (!notice.text) return;
    const timer = setTimeout(() => setNotice(({ id }) => ({ id, text: "" })), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  return mounted && createPortal(<div data-notices="" role="status">{notice.text && <p key={notice.id}><CircleCheck aria-hidden />{notice.text}</p>}</div>, document.body);
}
