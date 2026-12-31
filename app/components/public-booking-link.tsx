"use client";

import { useCallback, useEffect, useState } from "react";

import { PublicBooking } from "./public-booking";
import { PublicLoader } from "./page-loader";
import { PublicPage } from "./public-page";
import { Button } from "./ui";

type LinkQuestion = {
  id: string;
  label: string;
  questionType: "short_text" | "long_text" | "single_choice";
  options: string[] | null;
  required: boolean;
};

type PublicLink = {
  kind: "event_type" | "one_off";
  bookingHorizonDays: number;
  requiresCode: boolean;
  bringsOthers?: boolean;
  canSendEmail: boolean;
  host: { name: string; timezone: string; username: string | null; photo: string | null; logo: string | null };
  meeting: { name: string; durationMinutes: number; description: string | null; location: string | null };
  questions: LinkQuestion[];
  proposedStarts?: string[];
};

type LinkPageState =
  | { status: "loading" }
  | { status: "unavailable"; message: string; retryable?: boolean }
  | { status: "active"; link: PublicLink };

export function PublicBookingLink({ token, logo }: { token: string; logo?: string | null }) {
  const [state, setState] = useState<LinkPageState>({ status: "loading" });
  const [retryKey, setRetryKey] = useState(0);
  const handleLinkUnavailable = useCallback((message: "This link has already been used" | "This link is no longer available") => {
    setState({ status: "unavailable", message });
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    async function loadLink() {
      try {
        const response = await fetch(`/api/public/booking-links/${encodeURIComponent(token)}`, {
          signal: controller.signal,
        });
        const result = await response.json().catch(() => ({})) as PublicLink & { error?: string };
        if (!response.ok) {
          setState({
            status: "unavailable",
            message: result.error === "This link has already been used"
              ? "This link has already been used"
              : result.error === "This link is no longer available"
                ? "This link is no longer available"
                : "This link could not be opened.",
            retryable: result.error !== "This link has already been used" && result.error !== "This link is no longer available",
          });
          return;
        }
        if (
          (result.kind !== "event_type" && result.kind !== "one_off") ||
          !Number.isInteger(result.bookingHorizonDays) || result.bookingHorizonDays < 1 || result.bookingHorizonDays > 365 ||
          typeof result.host?.name !== "string" ||
          typeof result.host?.timezone !== "string" ||
          typeof result.meeting?.name !== "string" ||
          !Number.isInteger(result.meeting?.durationMinutes) ||
          !Array.isArray(result.questions) ||
          (result.kind === "one_off" && (!Array.isArray(result.proposedStarts) || result.proposedStarts.some((start) => typeof start !== "string")))
        ) {
          throw new Error();
        }
        setState({ status: "active", link: result });
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          setState({ status: "unavailable", message: "This link could not be opened.", retryable: true });
        }
      }
    }

    void loadLink();
    return () => controller.abort();
  }, [retryKey, token]);

  if (state.status === "loading") return <PublicLoader label="Loading" logo={logo} />;

  if (state.status === "unavailable") return <PublicPage title={state.message} note={state.retryable ? undefined : "Ask the person who sent it for a new one."}>
    {state.retryable && <div><Button type="button" variant="secondary" onClick={() => { setState({ status: "loading" }); setRetryKey((current) => current + 1); }}>Try again</Button></div>}
  </PublicPage>;

  const { link } = state;
  return <PublicBooking host={link.host} meeting={link.meeting} note={link.kind === "one_off" ? "You can cancel this meeting later, but not move it to another time." : undefined}
    questions={link.questions} horizonDays={link.bookingHorizonDays} requiresCode={link.requiresCode} bringsOthers={link.bringsOthers} canSendEmail={link.canSendEmail} idPrefix="booking-link"
    bookingLink={{ token, kind: link.kind }} offeredStarts={link.kind === "one_off" ? link.proposedStarts : undefined} onBookingLinkUnavailable={handleLinkUnavailable} />;
}
