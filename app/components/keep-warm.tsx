"use client";

import { PrefetchKind } from "next/dist/client/components/router-reducer/router-reducer-types";
import { useRouter } from "next/navigation";
import { startTransition, useEffect, useRef } from "react";

const kept = 4, freshFor = 10_000;

/** Keeps moving around instant: the last pages stay loaded, and one that is shown again is refreshed quietly behind.
 *  Signing out leaves the document, so nothing stays then. The server checks access on every request, as always. */
export function KeepWarm({ path }: { path: string }) {
  const router = useRouter(), visited = useRef(new Map<string, number>());
  useEffect(() => {
    const pages = visited.current, before = pages.get(path);
    pages.delete(path); pages.set(path, Date.now());
    for (const old of pages.keys()) if (pages.size > kept) pages.delete(old);
    const keep = (href: string) => router.prefetch(href, {
      kind: PrefetchKind.FULL,
      // After a save or a quiet refresh the kept pages are out of date: load them again.
      onInvalidate: () => { setTimeout(() => { if (pages.has(href)) keep(href); }, 500); },
    });
    const timer = setTimeout(() => {
      if (before !== undefined && Date.now() - before > freshFor) startTransition(() => router.refresh());
      keep(path);
    }, 300);
    return () => clearTimeout(timer);
  }, [path, router]);
  return null;
}
