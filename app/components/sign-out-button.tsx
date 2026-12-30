"use client";

import { useState } from "react";
import { authClient } from "./auth-client";

export function useSignOut() {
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
    // A full load, so that no page of this person stays in memory.
    window.location.replace("/login");
  }

  return { signOut, pending, error };
}
