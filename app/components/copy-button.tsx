"use client";

import { useEffect, useState } from "react";

import { Button } from "./ui";

export function CopyButton({ value, disabled = false, label = "Copy" }: { value: string; disabled?: boolean; label?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);

  async function copy() {
    setFailed(false);
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(value);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = value;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        try {
          textarea.select();
          if (!document.execCommand("copy")) throw new Error("Clipboard write failed");
        } finally {
          textarea.remove();
        }
      }
      setCopied(true);
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <Button type="button" variant="secondary" onClick={copy} disabled={disabled || !value}>
        {copied ? "Copied" : label}
      </Button>
      {failed && <span className="copy-error">Copy failed. Select the URL and copy it manually.</span>}
    </>
  );
}
