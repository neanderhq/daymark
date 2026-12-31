"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button as IconButton } from "../../components/ui/button";
import { notify } from "./notices";
import { Tip } from "./tip";
import { Button } from "./ui";

export async function copyText(value: string) {
  if (navigator.clipboard) return navigator.clipboard.writeText(value);
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  Object.assign(field.style, { position: "fixed", opacity: "0" });
  document.body.appendChild(field);
  try {
    field.select();
    if (!document.execCommand("copy")) throw new Error();
  } finally {
    field.remove();
  }
}

/** For a menu, which closes when it is pressed. */
export const copyLink = (value: string) => void copyText(value).then(() => notify("Link copied."), () => notify(`Copying did not work. The link is ${value}`));

export function CopyButton({ value, disabled = false, label = "Copy link", name, icon = false }: { value: string; disabled?: boolean; label?: string; /** What is copied, read out after the label. */ name?: string; icon?: boolean }) {
  const [state, setState] = useState<"" | "copied" | "failed">("");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState(""), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const press = { type: "button" as const, disabled: disabled || !value, "aria-label": name ? `${label} for ${name}` : icon ? label : undefined, onClick: () => void copyText(value).then(() => setState("copied"), () => setState("failed")) };
  const mark = state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />;
  return <>
    {icon ? <Tip label={state === "copied" ? "Copied" : label}><IconButton {...press} variant="ghost" size="icon">{mark}</IconButton></Tip> : <Button {...press} variant="secondary">{mark}{state === "copied" ? "Copied" : label}</Button>}
    <span role="status" className={state === "failed" ? "text-sm" : "sr-only"}>{state === "copied" ? "Copied" : state === "failed" ? `Copying did not work. The link is ${value}` : ""}</span>
  </>;
}
