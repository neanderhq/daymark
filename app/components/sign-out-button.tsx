"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LogOut } from "lucide-react";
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
    <DropdownMenuItem onSelect={event => { event.preventDefault(); void signOut(); }} disabled={pending}><LogOut aria-hidden />{pending ? "Signing out…" : "Sign out"}</DropdownMenuItem>
    {error && <span role="alert">{error}</span>}
  </>;
}
