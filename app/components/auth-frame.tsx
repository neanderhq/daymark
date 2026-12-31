"use client"

import { Eye, EyeOff } from "lucide-react";
import Link from "next/link";
import { useState, type ComponentProps, type ReactNode } from "react";
import "../auth.css";
import { BrandMark } from "./brand-mark";
import { Tip } from "./tip";

// One frame for every signed-out account screen. Products change the words and
// the options, never the layout. Render it at the protected route's entry point.
export function AuthFrame({ title, description, options, footer, children }: {
  title: string; description: string; options?: ReactNode; footer?: ReactNode; children: ReactNode
}) {
  return (
    <main data-auth-page="">
      <div data-auth-column="">
        <Link data-ui="auth-brand" href="/login"><BrandMark auth /><span data-ui="brand-name">Neander Meeting Booking</span></Link>
        <section data-auth-card="">
          <header data-auth-heading="">
            <h1 tabIndex={-1}>{title}</h1>
            <p>{description}</p>
          </header>
          {children}
          {options && <div data-auth-options="">{options}</div>}
        </section>
        {footer && <p data-auth-footer="">{footer}</p>}
      </div>
    </main>
  )
}

// Use for every password on an account screen: sign in, registration, invitation and reset.
// It starts hidden on each visit and keeps the typed value when it switches.
export function PasswordField({ label = "Password", id = "password", children, ...input }: Omit<ComponentProps<"input">, "type"> & { label?: string }) {
  const [shown, setShown] = useState(false)
  const Icon = shown ? EyeOff : Eye
  return (
    <div data-auth-field="">
      <label htmlFor={id}>{label}</label>
      <input id={id} name={id} required {...input} type={shown ? "text" : "password"} autoCapitalize="none" spellCheck={false} />
      <Tip label={shown ? "Hide password" : "Show password"}><button type="button" data-auth-reveal="" aria-controls={id} aria-label={shown ? "Hide password" : "Show password"} onClick={() => setShown(!shown)}><Icon aria-hidden /></button></Tip>
      {children}
    </div>
  )
}

/** One plain sentence. When it names the right address of the app, that address is a link to the same page there. */
export function AuthMessage({ kind = "error", children, ...props }: Omit<ComponentProps<"p">, "children"> & { kind?: "error" | "notice"; children: string }) {
  const [before, address, after] = children.split(/(https?:\/\/\S*[^\s.,])/)
  return (
    <p data-auth-message={kind} role={kind === "error" ? "alert" : "status"} {...props}>
      {before}{address && <a href={address + window.location.pathname + window.location.search}>{address}</a>}{after}
    </p>
  )
}
