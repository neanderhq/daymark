"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "./auth-client";

export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    setPending(true);
    setError("");
    try {
      await authClient.signOut();
    } catch {
      setError("Sign-out could not complete. Try again.");
      setPending(false);
      return;
    }
    router.replace("/login");
    router.refresh();
  }

  return <>
    <button className="text-link" onClick={signOut} disabled={pending}>{pending ? "Signing out…" : "Log out"}</button>
    {error && <span role="alert">{error}</span>}
  </>;
}
