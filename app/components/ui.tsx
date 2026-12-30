import { Inbox } from "lucide-react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button as FoundationButton } from "../../components/ui/button";
import { Card as FoundationCard } from "../../components/ui/card";
import { Input as FoundationInput } from "../../components/ui/input";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" };

export function Button({ className = "", variant = "primary", ...props }: ButtonProps) {
  return <FoundationButton data-action={variant} variant={variant === "secondary" ? "outline" : "default"} className={`button ${className}`} {...props} />;
}

type InputProps = InputHTMLAttributes<HTMLInputElement> & { label: string; error?: string; hint?: string };

export function Input({ id, label, error, hint, className = "", ...props }: InputProps) {
  const inputId = id ?? props.name;
  return (
    <div className="field">
      <label htmlFor={inputId}>{label}</label>
      <FoundationInput id={inputId} className={`input ${className}`} aria-invalid={Boolean(error)} aria-describedby={error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined} {...props} />
      {hint && !error && <span className="field-hint" id={`${inputId}-hint`}>{hint}</span>}
      {error && <ErrorField id={`${inputId}-error`}>{error}</ErrorField>}
    </div>
  );
}

export function ErrorField({ children, id }: { children: ReactNode; id?: string }) {
  return <Alert className="error-field" variant="destructive" id={id}><AlertDescription>{children}</AlertDescription></Alert>;
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <FoundationCard className={`card block p-0 shadow-none ${className}`}>{children}</FoundationCard>;
}

export function PageHeader({ eyebrow, title, description, action }: { eyebrow?: string; title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="page-header">
      <div>
        {eyebrow && <p className="eyebrow page-eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        {description && <p className="page-description">{description}</p>}
      </div>
      {action && <div className="page-header-action">{action}</div>}
    </div>
  );
}

export function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="empty-state">
      <span className="empty-orbit" aria-hidden="true"><Inbox size={18} /></span>
      <h3>{title}</h3>
      <p>{description}</p>
    </div>
  );
}
