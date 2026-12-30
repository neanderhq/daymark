"use client";

import { useRef, useState, type FormEvent } from "react";
import { authClient } from "../auth-client";
import { Button, ErrorField, Input } from "../ui";

export function PasswordForm({ email }: { email: string }) {
  const form = useRef<HTMLFormElement>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setError(""); setSaved(false); setPending(true);
    try {
      const result = await authClient.changePassword({ email, current: String(values.get("current")), next: String(values.get("next")) });
      if (result.error) { setError(result.error.message); return; }
      form.current?.reset();
      setSaved(true);
    } catch { setError("Your password could not be changed. Check your connection and try again."); }
    finally { setPending(false); }
  }

  return (
    <form ref={form} className="form-stack profile-form" method="post" onSubmit={submit}>
      <input type="email" name="email" autoComplete="username" value={email} readOnly hidden />
      <Input name="current" label="Current password" type="password" autoComplete="current-password" required />
      <Input name="next" label="New password" type="password" autoComplete="new-password" minLength={8} maxLength={128} hint="Use at least 8 characters. You stay signed in here and are signed out everywhere else." required />
      {error && <ErrorField>{error}</ErrorField>}
      {saved && <p className="success-message" role="status">Your password is changed.</p>}
      <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Change password"}</Button>
    </form>
  );
}
