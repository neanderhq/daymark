"use client";

import { useEffect } from "react";
import { PublicPage } from "../../components/public-page";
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
  return <PublicPage title="This poll link isn’t valid" note="Check that you copied the whole link, or ask the person who sent it for a new one." />;
}
