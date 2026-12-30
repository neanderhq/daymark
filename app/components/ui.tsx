"use client";

import { Check, ChevronsUpDown, Inbox, type LucideIcon } from "lucide-react";
import { useId, useMemo, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button as FoundationButton } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input as FoundationInput } from "../../components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { Textarea } from "../../components/ui/textarea";
import { formatMinute } from "../../server/timezone";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" };

export function Button({ variant = "primary", ...props }: ButtonProps) {
  return <FoundationButton data-action={variant} variant={variant === "secondary" ? "outline" : "default"} {...props} />;
}

export function ErrorField({ children, id }: { children: ReactNode; id?: string }) {
  return <Alert data-form-error="" variant="destructive" id={id}><AlertDescription>{children}</AlertDescription></Alert>;
}

type FieldProps = { id: string; label: string; hint?: ReactNode; error?: string; optional?: boolean; children: ReactNode };

export function Field({ id, label, hint, error, optional, children }: FieldProps) {
  return <div data-field="">
    <label id={`${id}-label`} htmlFor={id}>{label}{optional && <span> (optional)</span>}</label>
    {children}
    {error ? <p id={`${id}-error`} role="alert">{error}</p> : hint && <p id={`${id}-hint`}>{hint}</p>}
  </div>;
}

type Extra = { label: string; error?: string; hint?: ReactNode; optional?: boolean };
const described = (id: string, error?: string, hint?: ReactNode) => error ? `${id}-error` : hint ? `${id}-hint` : undefined;

export function Input({ id, label, error, hint, optional, ...props }: InputHTMLAttributes<HTMLInputElement> & Extra) {
  const own = id ?? props.name!;
  return <Field id={own} label={label} error={error} hint={hint} optional={optional}>
    <FoundationInput id={own} aria-invalid={error ? true : undefined} aria-describedby={described(own, error, hint)} {...props} />
  </Field>;
}

export function TextArea({ id, label, error, hint, optional, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & Extra) {
  const own = id ?? props.name!;
  return <Field id={own} label={label} error={error} hint={hint} optional={optional}>
    <Textarea id={own} aria-invalid={error ? true : undefined} aria-describedby={described(own, error, hint)} {...props} />
  </Field>;
}

export type Option = { value: string; label: string };

/** A short list to pick one from. More than eight names need SearchSelect. */
export function Choice({ id, value, onChange, options, label, placeholder, disabled, required, name, className = "w-full" }: {
  id?: string; value: string; onChange: (value: string) => void; options: readonly Option[]; label?: string; placeholder?: string; disabled?: boolean; required?: boolean; name?: string; className?: string;
}) {
  return <Select value={value} onValueChange={onChange} disabled={disabled} required={required} name={name}>
    <SelectTrigger id={id} aria-label={label} className={className}><SelectValue placeholder={placeholder} /></SelectTrigger>
    <SelectContent position="popper" align="start" className="max-h-72">
      {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
    </SelectContent>
  </Select>;
}

const quarters = Array.from({ length: 96 }, (_, index) => index * 15);

/** A time of day in steps of 15 minutes. A saved time between the steps stays in the list. */
export function TimeChoice({ label, value, onChange, end = false }: { label: string; value: number; onChange: (minute: number) => void; /** Also offers the last minute of the day. */ end?: boolean }) {
  const options = useMemo(() => [...new Set([...quarters, value, ...(end ? [1439] : [])])].sort((a, b) => a - b)
    .map(minute => ({ value: String(minute), label: end && minute === 1439 ? "Midnight" : formatMinute(minute) })), [end, value]);
  return <Choice label={label} value={String(value)} onChange={next => onChange(Number(next))} options={options} className="w-32" />;
}

/** One of many names, found by typing any part of it. */
export function SearchSelect({ id, label, value, onChange, options, disabled }: {
  id: string; /** What is chosen, for people who cannot see the field's own label. */ label: string; value: string; onChange: (value: string) => void; options: readonly Option[]; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [at, setAt] = useState(0);
  const list = useId(), box = useRef<HTMLDivElement>(null);
  const parts = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = options.filter(option => { const text = `${option.label} ${option.value}`.toLowerCase(); return parts.every(part => text.includes(part)); }).slice(0, 60);
  const shown = options.find(option => option.value === value)?.label ?? value;
  const move = (next: number) => {
    const to = Math.max(0, Math.min(found.length - 1, next));
    setAt(to);
    box.current?.children[to]?.scrollIntoView({ block: "nearest" });
  };
  const pick = (next: string) => { onChange(next); setOpen(false); };
  return <Popover open={open} onOpenChange={next => { setOpen(next); setQuery(""); setAt(0); }}>
    <PopoverTrigger asChild>
      <button type="button" id={id} role="combobox" aria-expanded={open} aria-controls={list} aria-label={`${label}: ${shown}`} disabled={disabled} data-slot="select-trigger" data-search-select="">
        <span>{shown}</span><ChevronsUpDown aria-hidden />
      </button>
    </PopoverTrigger>
    <PopoverContent align="start" collisionPadding={12} data-search-list="" className="w-(--radix-popover-trigger-width) min-w-64 p-0">
      <FoundationInput autoFocus role="searchbox" placeholder="Search" aria-label={`Search ${label.toLowerCase()}`} aria-controls={list} aria-activedescendant={found[at] && `${list}-${at}`} value={query}
        onChange={event => { setQuery(event.target.value); setAt(0); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown") { event.preventDefault(); move(at + 1); }
          if (event.key === "ArrowUp") { event.preventDefault(); move(at - 1); }
          if (event.key === "Enter") { event.preventDefault(); if (found[at]) pick(found[at].value); }
        }} />
      <div ref={box} id={list} role="listbox" aria-label={label}>
        {found.map((option, index) => <div key={option.value} id={`${list}-${index}`} role="option" aria-selected={option.value === value} data-active={index === at || undefined}
          onPointerMove={() => setAt(index)} onClick={() => pick(option.value)}>{option.label}{option.value === value && <Check aria-hidden />}</div>)}
        {!found.length && <p role="status">Nothing found. Try another word.</p>}
      </div>
    </PopoverContent>
  </Popover>;
}

/** A box to tick with its words. The whole line can be pressed. */
export function Tick({ checked, onChange, children, disabled }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode; disabled?: boolean }) {
  return <label data-tick=""><Checkbox checked={checked} disabled={disabled} onCheckedChange={next => onChange(next === true)} /><span>{children}</span></label>;
}

export type Tone = "neutral" | "info" | "success" | "warning" | "critical";

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <Badge variant="secondary" data-status-badge={tone === "neutral" ? "" : tone}><i data-dot="" aria-hidden />{children}</Badge>;
}

export function EmptyState({ title, description, icon: Icon = Inbox, children }: { title: string; description: string; icon?: LucideIcon; children?: ReactNode }) {
  return <div data-empty="">
    <Icon aria-hidden />
    <h3>{title}</h3>
    <p>{description}</p>
    {children}
  </div>;
}
