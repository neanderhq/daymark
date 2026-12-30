"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { formatSpan } from "../../server/timezone";

// Pages inside other websites may not be allowed to remember anything. Then the choice lasts for this visit.
function read(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function keep(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* This visit only. */ } }

const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** One of two choices, remembered on this device. The first value stands until the page has read it. */
function useRemembered<Value extends string>(key: string, values: readonly [Value, Value], usual?: () => Value) {
  const [value, setValue] = useState<Value>(values[0]);
  useBeforePaint(() => {
    const saved = read(key) as Value | null;
    setValue(saved && values.includes(saved) ? saved : usual?.() ?? values[0]);
  // The choices never change while a page is open.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return [value, (next: Value) => { setValue(next); keep(key, next); }] as const;
}

/** 12 or 24 hours: what this browser prefers, until the guest chooses. */
export const useClock = () => useRemembered("daymark.clock", ["12", "24"], () =>
  new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 === false ? "24" : "12");
export const useBookingView = () => useRemembered("daymark.booking-view", ["month", "week"]);

/** Date and time the way the guest reads the clock. */
export function GuestSpan({ start, end, timezone }: { start: string; end: string; timezone: string }) {
  const [clock] = useClock();
  return <>{formatSpan(new Date(start), new Date(end), timezone, clock === "24")}</>;
}
