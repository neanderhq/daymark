"use client";
import { LoaderCircle } from "lucide-react";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { BookingCalendar } from "./booking-calendar";
import { Button, Choice, ErrorField, Field, Input, SearchSelect, TextArea } from "./ui";
import { zones, zonesWith } from "./zones";
import { formatInstant, formatTimeInTimezone, zoneName } from "../../server/timezone";

type Question = {
  id: string;
  label: string;
  questionType: "short_text" | "long_text" | "single_choice";
  options: string[] | null;
  required: boolean;
};

type BookingWidgetProps = {
  username?: string;
  eventSlug?: string;
  durationMinutes: number;
  questions: Question[];
  horizonDays: number | null;
  idPrefix?: string;
  bookingLink?: {
    token: string;
    kind: "event_type" | "one_off";
  };
  offeredStarts?: string[];
  /** The host asks for a code from an email before the meeting is booked. */
  requiresCode?: boolean;
  canSendEmail?: boolean;
  hostName?: string;
  onBookingLinkUnavailable?: (message: "This link has already been used" | "This link is no longer available") => void;
  reschedule?: ({
    token: string;
    bookingId?: never;
  } | {
    bookingId: string;
    token?: never;
  }) & {
    timezone: string;
    onRescheduled: () => void;
  };
};

function formatDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function todayInZone(timezone: string): string {
  return calendarDateInZone(new Date(), timezone);
}

function calendarDateInZone(instant: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return formatDateParts(Number(values.year), Number(values.month), Number(values.day));
}

function offeredDatesInZone(starts: string[], timezone: string): string[] {
  const now = Date.now();
  return [...new Set(starts
    .map((start) => ({ start, timestamp: Date.parse(start) }))
    .filter(({ timestamp }) => Number.isFinite(timestamp) && timestamp > now)
    .sort((left, right) => left.timestamp - right.timestamp)
    .map(({ timestamp }) => calendarDateInZone(new Date(timestamp), timezone)))];
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const result = new Date(Date.UTC(year, month - 1, day + days));
  return formatDateParts(result.getUTCFullYear(), result.getUTCMonth() + 1, result.getUTCDate());
}

function formatDateLabel(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

export function BookingWidget({
  username,
  eventSlug,
  durationMinutes,
  questions,
  horizonDays,
  idPrefix = "booking",
  bookingLink,
  offeredStarts,
  requiresCode = false,
  canSendEmail = true,
  hostName = "the host",
  onBookingLinkUnavailable,
  reschedule,
}: BookingWidgetProps) {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  const [timezone, setTimezone] = useState("UTC");
  const [date, setDate] = useState("");
  const [month, setMonth] = useState("");
  const [days, setDays] = useState<Record<string, string[]>>({});
  const [loadedKey, setLoadedKey] = useState("");
  const detailsHeading = useRef<HTMLHeadingElement>(null);
  const pickerHeading = useRef<HTMLHeadingElement>(null);
  const previousSelection = useRef<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [availabilityError, setAvailabilityError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitPending, setSubmitPending] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [verifyingEmail, setVerifyingEmail] = useState(false);
  const [verificationCode, setVerificationCode] = useState("");
  const [codeNote, setCodeNote] = useState("");
  const [resendWait, setResendWait] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});

  useEffect(() => {
    const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const selectedTimezone = reschedule?.timezone ?? (zones.some(zone => zone.value === browserTimezone) ? browserTimezone : "UTC");
    setTimezone(selectedTimezone);
    const offeredDates = bookingLink?.kind === "one_off" && offeredStarts
      ? offeredDatesInZone(offeredStarts, selectedTimezone)
      : [];
    const initialDate = offeredDates[0] ?? todayInZone(selectedTimezone);
    setDate(initialDate);
    setMonth(initialDate.slice(0, 7));
    setMounted(true);
  }, [bookingLink?.kind, offeredStarts, reschedule?.timezone]);

  useEffect(() => {
    if (!mounted || !month || !timezone) return;
    const controller = new AbortController();
    setLoading(true);
    setAvailabilityError("");
    setDays({});

    async function loadSlots() {
      try {
        const params = new URLSearchParams({ month, tz: timezone });
        const availabilityUrl = bookingLink
          ? `/api/public/booking-links/${encodeURIComponent(bookingLink.token)}/availability?${params}`
          : (() => {
              if (!username || !eventSlug) throw new Error();
              params.set("username", username);
              params.set("eventSlug", eventSlug);
              if (reschedule?.bookingId) params.set("rescheduleBookingId", reschedule.bookingId);
              if (reschedule?.token) params.set("rescheduleToken", reschedule.token);
              return `/api/public/availability?${params}`;
            })();
        const response = await fetch(availabilityUrl, { signal: controller.signal });
        const result = (await response.json()) as { days?: Record<string, string[]>; error?: string };
        // The month or zone can change while the response body is still arriving.
        if (controller.signal.aborted) return;
        if (
          bookingLink &&
          (response.status === 404 || response.status === 410) &&
          (result.error === "This link has already been used" || result.error === "This link is no longer available")
        ) {
          onBookingLinkUnavailable?.(result.error);
          return;
        }
        if (response.status === 503 && result.error) {
          setAvailabilityError(result.error);
          return;
        }
        if (!response.ok || !result.days) throw new Error();
        setDays(result.days);
        setLoadedKey(`${month}|${timezone}`);
        const freeDays = Object.keys(result.days).filter(day => result.days![day].length > 0);
        setDate(current => result.days![current]?.length ? current : freeDays[0] ?? `${month}-01`);
      } catch {
        if (!controller.signal.aborted) {
          setAvailabilityError("Times couldn’t be loaded. Please try again.");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }

    void loadSlots();
    return () => controller.abort();
  }, [bookingLink?.token, month, eventSlug, mounted, onBookingLinkUnavailable, refreshKey, reschedule?.bookingId, reschedule?.token, timezone, username]);

  useEffect(() => {
    if (resendWait <= 0) return;
    const timer = setTimeout(() => setResendWait(resendWait - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendWait]);

  function chooseTimezone(nextTimezone: string) {
    if (reschedule) return;
    if (nextTimezone === timezone) return;
    setTimezone(nextTimezone);
    setMonth((date || todayInZone(nextTimezone)).slice(0, 7));
    const nextToday = todayInZone(nextTimezone);
    const nextMaximumDate = bookingLink?.kind === "one_off" || horizonDays === null ? "" : addDays(nextToday, horizonDays - 1);
    if (bookingLink?.kind === "one_off" && offeredStarts) {
      const offeredDates = offeredDatesInZone(offeredStarts, nextTimezone);
      chooseDate(offeredDates.includes(date) ? date : offeredDates[0] ?? nextToday);
    } else if (!date) {
      chooseDate(nextToday);
    } else if (date < nextToday) {
      chooseDate(nextToday);
    } else if (nextMaximumDate && date > nextMaximumDate) {
      chooseDate(nextMaximumDate);
    }
    setSelected(null);
    setAvailabilityError("");
    setSubmitError("");
  }

  function chooseDate(nextDate: string) {
    setDate(nextDate);
    setMonth(nextDate.slice(0, 7));
    setSelected(null);
    setSubmitError("");
  }

  async function submitBooking(event?: FormEvent<HTMLFormElement>, resend = false) {
    event?.preventDefault();
    if (!selected || submitPending) return;
    setCodeNote("");
    setSubmitPending(true);
    setSubmitError("");
    try {
      const bookingUrl = reschedule
        ? reschedule.bookingId
          ? `/api/bookings/${reschedule.bookingId}/reschedule`
          : `/api/public/bookings/${reschedule.token}/reschedule`
        : bookingLink
          ? `/api/public/booking-links/${encodeURIComponent(bookingLink.token)}`
          : "/api/public/bookings";
      const response = await fetch(bookingUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reschedule ? { startUtc: selected } : {
          ...(!bookingLink ? { username, eventSlug } : {}),
          startUtc: selected,
          timezone,
          name,
          email,
          ...(resend ? { resendCode: true } : verifyingEmail ? { verificationCode: verificationCode.trim() } : {}),
          answers: questions.map((question) => ({
            questionId: question.id,
            answer: (answers[question.id] ?? "").trim(),
          })),
        }),
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string; confirmationToken?: string; verificationRequired?: boolean };
      if (!reschedule && response.status === 202 && result.verificationRequired) {
        setVerifyingEmail(true);
        setResendWait(30);
        if (resend) {
          setVerificationCode("");
          setCodeNote("We sent a new code. Older codes no longer work.");
        }
        return;
      }
      if (
        response.status === 409 ||
        (response.status === 400 && result.error === "Choose an available time.")
      ) {
        setSubmitError(result.error || "This time was just booked. Choose another.");
        setSelected(null);
        setRefreshKey((current) => current + 1);
        return;
      }
      if (!response.ok) {
        if (
          bookingLink &&
          (response.status === 404 || response.status === 410) &&
          (result.error === "This link has already been used" || result.error === "This link is no longer available")
        ) {
          onBookingLinkUnavailable?.(result.error);
          return;
        }
        setSubmitError(result.error || (reschedule
          ? "The meeting could not be moved. Try again."
          : "The meeting could not be booked. Try again."));
        return;
      }
      if (reschedule) {
        reschedule.onRescheduled();
        return;
      }
      if (!result.confirmationToken) throw new Error();
      router.push(`/booking/${result.confirmationToken}`);
    } catch {
      setSubmitError(reschedule
        ? "There is no connection right now. Check it and try again."
        : "There is no connection right now. Check it and try again.");
    } finally {
      setSubmitPending(false);
    }
  }

  const today = mounted ? todayInZone(timezone) : "";
  const maximumDate = bookingLink?.kind === "one_off" || horizonDays === null
    ? undefined
    : today ? addDays(today, horizonDays - 1) : "";
  const slotsStale = loadedKey !== `${month}|${timezone}`;
  const slots = days[date] ?? [];
  useEffect(() => {
    if (selected) detailsHeading.current?.focus();
    else if (previousSelection.current) pickerHeading.current?.focus();
    previousSelection.current = selected;
  }, [selected, verifyingEmail]);
  const formStep = reschedule
    ? { progress: "Step 2 of 2", heading: "Confirm your new time", submit: "Confirm new time", pending: "Moving…" }
    : verifyingEmail
      ? { progress: "Step 3 of 3", heading: "Check your email", submit: "Book meeting", pending: "Booking…" }
      : requiresCode ? { progress: "Step 2 of 3", heading: "Your details", submit: "Send email code", pending: "Sending code…" }
        : { progress: "Step 2 of 2", heading: "Your details", submit: "Book meeting", pending: "Booking…" };

  if (!reschedule && requiresCode && !canSendEmail) {
    return (
      <div data-widget="">
        <h2>Online booking is paused</h2>
        <p>We can’t send emails right now, so no meeting can be confirmed here. Contact {hostName} to agree on a time, or try again later.</p>
      </div>
    );
  }

  return (
    <div data-widget="">
      <p>{selected ? formStep.progress : reschedule || !requiresCode ? "Step 1 of 2" : "Step 1 of 3"}</p>
      <h2 ref={pickerHeading} tabIndex={-1} className={selected ? "sr-only" : undefined}>Choose a date and time</h2>
      {!selected && <>
        {mounted && (reschedule ? <p>Times are in {zoneName(timezone)}.</p>
          : <Field id={`${idPrefix}-timezone`} label="Time zone"><SearchSelect id={`${idPrefix}-timezone`} label="Time zone" value={timezone} options={zonesWith(timezone)} onChange={chooseTimezone} /></Field>)}

        {mounted && !availabilityError && <BookingCalendar month={month} date={date} availableDates={Object.keys(days).filter(day => days[day].length > 0)}
          loading={loading || slotsStale} min={today} max={maximumDate}
          onMonth={value => { setMonth(value); setSelected(null); }} onDate={chooseDate} />}

        {availabilityError && !loading && <>
          <ErrorField>{availabilityError}</ErrorField>
          <div><Button type="button" variant="secondary" onClick={() => { setAvailabilityError(""); setRefreshKey((current) => current + 1); }}>Try again</Button></div>
        </>}
        {mounted && date && !availabilityError && <section aria-label="Free times" data-times="">
          <h3>{formatDateLabel(date)}</h3>
          {loading || slotsStale ? <p>Loading times…</p>
            : slots.length > 0 ? <div>
              {slots.map((slot) => <Button key={slot} type="button" variant="secondary" aria-label={`Choose ${formatTimeInTimezone(new Date(slot), timezone)}`}
                onClick={() => { setSelected(slot); setSubmitError(""); }}>{formatTimeInTimezone(new Date(slot), timezone)}</Button>)}
            </div>
            : <p>No free times on this day. Try another date.</p>}
        </section>}
        {submitError && <ErrorField>{submitError}</ErrorField>}
      </>}
      {selected && (
        <form data-form="" method="post" onSubmit={submitBooking}>
          <h2 ref={detailsHeading} tabIndex={-1}>{formStep.heading}</h2>
          <p data-note=""><strong>{formatInstant(new Date(selected), timezone)}</strong><br />{zoneName(timezone, new Date(selected))} · {durationMinutes} minutes</p>
          {!reschedule && !verifyingEmail && <>
            <Input id={`${idPrefix}-name`} label="Your name" name="name" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required />
            <Input id={`${idPrefix}-email`} label="Email" name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} disabled={submitPending} hint={requiresCode || !canSendEmail ? undefined : "We send the booking to this address."} required />
            {questions.map((question) => {
              const inputId = `${idPrefix}-question-${question.id}`;
              const value = answers[question.id] ?? "";
              const updateAnswer = (answer: string) => setAnswers((current) => ({ ...current, [question.id]: answer }));
              const field = { id: inputId, label: question.label, optional: !question.required, required: question.required, value };
              if (question.questionType === "single_choice") return <Field key={question.id} id={inputId} label={question.label} optional={!question.required}>
                <Choice id={inputId} value={value} onChange={updateAnswer} required={question.required} name={inputId} placeholder="Choose one" options={(question.options ?? []).map(option => ({ value: option, label: option }))} />
              </Field>;
              return question.questionType === "long_text"
                ? <TextArea key={question.id} {...field} rows={4} maxLength={2000} onChange={(event) => updateAnswer(event.target.value)} />
                : <Input key={question.id} {...field} maxLength={500} onChange={(event) => updateAnswer(event.target.value)} />;
            })}
          </>}
          {verifyingEmail && <>
            <p>We sent a code to {email}. It works for 10 minutes. Your time is booked when you enter it.</p>
            <Input id={`${idPrefix}-verification-code`} label="Email code" hint="Six digits" autoComplete="one-time-code" inputMode="numeric" maxLength={12} spellCheck={false} value={verificationCode} onChange={(event) => setVerificationCode(event.target.value)} required />
            <p>No email? Check your spam folder.{" "}
              <button type="button" data-link="" disabled={submitPending || resendWait > 0} onClick={() => void submitBooking(undefined, true)}>
                {resendWait > 0 ? `Send again in ${resendWait} s` : "Send again"}
              </button>
            </p>
            <p role="status">{codeNote}</p>
          </>}
          {submitError && <ErrorField>{submitError}</ErrorField>}
          <div data-form-actions="">
            <Button type="submit" disabled={submitPending} aria-busy={submitPending}>{submitPending && <LoaderCircle aria-hidden data-loader="spin" />}{submitPending ? formStep.pending : formStep.submit}</Button>
            {verifyingEmail && <Button type="button" variant="secondary" disabled={submitPending} onClick={() => { setVerifyingEmail(false); setVerificationCode(""); setCodeNote(""); setSubmitError(""); }}>Edit details</Button>}
            <Button type="button" variant="secondary" disabled={submitPending} onClick={() => setSelected(null)}>Choose another time</Button>
          </div>
        </form>
      )}
    </div>
  );
}
