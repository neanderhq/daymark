"use client";

import { useEffect } from "react";
import { themeKey } from "../../components/theme";

export default function MissingPoll() {
  // A direct 404 can be hydrated without the root layout's initial theme script.
  useEffect(() => {
    const system = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      let dark = system.matches;
      try {
        const choice = localStorage.getItem(themeKey);
        if (choice) dark = choice === "dark";
      } catch { /* System preference remains available. */ }
      document.documentElement.classList.toggle("dark", dark);
    };
    apply();
    system.addEventListener("change", apply);
    window.addEventListener("storage", apply);
    return () => {
      system.removeEventListener("change", apply);
      window.removeEventListener("storage", apply);
    };
  }, []);
  return <main className="dashboard-content"><h1>This poll link isn’t valid</h1><p>Check that you copied the whole link, or ask the host for a new one.</p></main>;
}
