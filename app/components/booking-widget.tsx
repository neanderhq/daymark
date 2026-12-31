"use client";
import { ArrowLeft, CalendarDays, CalendarRange, ChevronLeft, ChevronRight, Globe, LoaderCircle } from "lucide-react";

import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import { BookingCalendar } from "./booking-calendar";
import { BookingCard, Pair, type About } from "./booking-card";
import { monthDays, shiftMonth, weekOf } from "./booking-days";
import { BookingWeek } from "./booking-week";
import { useBookingView, useClock } from "./guest-clock";
import { PeopleFields } from "./forms/brought";
import { LogoLoader } from "./logo-loader";
import { ProductMark } from "./product-mark";
import { Tip } from "./tip";
import { Button, Choice, ErrorField, Field, Input, SearchSelect, TextArea } from "./ui";
import { zones, zonesWith } from "./zones";
import { addDaysToDateString as addDays, formatDay, formatInstant, formatTimeInTimezone, formatTimeSpan, getDateInTimezone, zoneName } from "../../server/timezone";

type Question = {
  id: string;
  label: string;
  questionType: "short_text" | "long_text" | "single_choice";
  options: string[] | null;
  required: boolean;
};

type BookingWidgetProps = {
  /** What the meeting is about, for the left of the card. Without it only the step is shown. */
  about?: About;
  /** Under the facts, or under the step where there are none. */
  aside?: ReactNode;
  /** The host's logo while the first times load. */
  logo?: string | null;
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
  /** The guest may add people. Then the code is needed as well. */
  bringsOthers?: boolean;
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

const todayInZone = (timezone: string) => getDateInTimezone(new Date(), timezone);

function offeredDatesInZone(starts: string[], timezone: string): string[] {
  const now = Date.now();
  return [...new Set(starts
    .map((start) => ({ start, timestamp: Date.parse(start) }))
    .filter(({ timestamp }) => Number.isFinite(timestamp) && timestamp > now)
    .sort((left, right) => left.timestamp - right.timestamp)
    .map(({ timestamp }) => getDateInTimezone(new Date(timestamp), timezone)))];
}

const usePlaced = typeof window === "undefined" ? useEffect : useLayoutEffect;
const none: Record<string, string[]> = {};

const dayWords = (day: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const shortDay = (day: string) => `${dayWords(day, { weekday: "short" })} ${Number(day.slice(8))}`;
/** "Dec 30, 2026 – Jan 5, 2027", with the year once where it is the same. */
function weekWords(week: string[]) {
  const first = week[0], last = week[6], day = { month: "short", day: "numeric" } as const;
  return `${dayWords(first, first.slice(0, 4) === last.slice(0, 4) ? day : { ...day, year: "numeric" })} – ${dayWords(last, { ...day, year: "numeric" })}`;
}

export function BookingWidget({
  about,
  aside,
  logo,
  username,
  eventSlug,
  durationMinutes,
  questions,
  horizonDays,
  idPrefix = "booking",
  bookingLink,
  offeredStarts,
  requiresCode = false,
  bringsOthers = false,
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
  // The free times of each month that was looked at, by month and time zone.
  const [months, setMonths] = useState<Record<string, Record<string, string[]>>>({});
  const [clock, setClock] = useClock(), h24 = clock === "24";
  const [preferred, setPreferred] = useBookingView();
  // A week needs room for seven days. The card can also stand in a drawer or inside another website.
  const [roomy, setRoomy] = useState(false);
  const frame = useRef<HTMLDivElement>(null), times = useRef<HTMLElement>(null), switched = useRef(false);
  const detailsHeading = useRef<HTMLHeadingElement>(null);
  const pickerHeading = useRef<HTMLHeadingElement>(null);
  const previousSelection = useRef<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [availabilityError, setAvailabilityError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitPending, setSubmitPending] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [people, setPeople] = useState<string[]>([]);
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

  usePlaced(() => {
    const place = frame.current;
    if (!place) return;
    const measure = () => setRoomy(place.clientWidth >= 640);
    measure();
    const size = new ResizeObserver(measure);
    size.observe(place);
    return () => size.disconnect();
  }, []);

  const view = roomy ? preferred : "month";
  const today = mounted ? todayInZone(timezone) : "";
  const maximumDate = bookingLink?.kind === "one_off" || horizonDays === null
    ? undefined
    : today ? addDays(today, horizonDays - 1) : "";
  const visible = useMemo(() => mounted && month ? monthDays(month, today, view === "month" && (!maximumDate || maximumDate.slice(0, 7) > month)) : [], [mounted, month, today, view, maximumDate]);
  const week = useMemo(() => mounted && date ? weekOf(date, today) : [], [mounted, date, today]);
  const needed = [...new Set([...visible, ...(view === "week" ? week : [])].flatMap(day => day && day >= today ? [day.slice(0, 7)] : []))].sort().join();
  const missing = needed.split(",").filter(name => name && !months[`${name}|${timezone}`]);
  const loading = mounted && missing.length > 0 && !availabilityError;
  const free = useMemo(() => Object.assign({}, none, ...needed.split(",").map(name => months[`${name}|${timezone}`])) as Record<string, string[]>, [needed, months, timezone]);
  const freeDays = useMemo(() => Object.keys(free).filter(day => free[day].length > 0).sort(), [free]);

  useEffect(() => {
    if (!mounted || !missing.length) return;
    const controller = new AbortController();
    setAvailabilityError("");

    async function loadMonth(name: string) {
      const params = new URLSearchParams({ month: name, tz: timezone });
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
      return { name, response, result };
    }

    async function load() {
      try {
        const answers = await Promise.all(missing.map(loadMonth));
        // The month or zone can change while the response body is still arriving.
        if (controller.signal.aborted) return;
        for (const { response, result } of answers) {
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
        }
        setMonths(known => ({ ...known, ...Object.fromEntries(answers.map(({ name, result }) => [`${name}|${timezone}`, result.days!])) }));
      } catch {
        if (!controller.signal.aborted) setAvailabilityError("Times couldn’t be loaded. Please try again.");
      }
    }

    void load();
    return () => controller.abort();
  // `needed` says which months; `refreshKey` asks for them again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingLink?.token, needed, eventSlug, mounted, onBookingLinkUnavailable, refreshKey, reschedule?.bookingId, reschedule?.token, timezone, username]);

  useEffect(() => {
    if (resendWait <= 0) return;
    const timer = setTimeout(() => setResendWait(resendWait - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendWait]);

  // The chosen day, or the first free one of the month on screen.
  const shown = freeDays.includes(date) && visible.includes(date) ? date : visible.find(day => day && freeDays.includes(day)) ?? "";
  const slots = free[shown] ?? [];
  // A personal link says itself which days it offers, so nobody has to search for them.
  const ahead = (after: string) => [...(bookingLink?.kind === "one_off" && offeredStarts ? offeredDatesInZone(offeredStarts, timezone) : []), ...freeDays].sort().find(day => day > after);
  function jump(day: string) {
    chooseDate(day);
    setMonth(day.slice(0, 7));
  }

  function chooseTimezone(nextTimezone: string) {
    if (reschedule || nextTimezone === timezone) return;
    const nextToday = todayInZone(nextTimezone), last = maximumDate && addDays(nextToday, horizonDays! - 1);
    const offered = bookingLink?.kind === "one_off" && offeredStarts ? offeredDatesInZone(offeredStarts, nextTimezone) : null;
    let next = shown || date || nextToday;
    if (offered && !offered.includes(next)) next = offered[0] ?? nextToday;
    if (next < nextToday) next = nextToday;
    if (last && next > last) next = last;
    setTimezone(nextTimezone);
    setDate(next);
    // The month on screen stays, also when it shows the first days of the next one.
    if (offered || month < nextToday.slice(0, 7) || (view === "week" && next !== date)) setMonth(next.slice(0, 7));
    setSelected(null);
    setAvailabilityError("");
    setSubmitError("");
  }

  function chooseDate(nextDate: string) {
    setDate(nextDate);
    setSelected(null);
    setSubmitError("");
  }

  function chooseWeek(step: number) {
    const next = addDays(week[0], step * 7);
    chooseDate(next);
    setMonth(next.slice(0, 7));
    setAvailabilityError("");
  }

  function choose(start: string, day: string) {
    setDate(day);
    setSelected(start);
    setSubmitError("");
  }

  function refresh() {
    setMonths({});
    setAvailabilityError("");
    setRefreshKey((current) => current + 1);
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
          ...(people.length ? { people } : {}),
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
        // The chosen time was free a moment ago, so say what happened to it.
        setSubmitError(response.status === 400 ? "This time was just taken. Choose another one." : result.error || "This time was just taken. Choose another one.");
        setSelected(null);
        refresh();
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
        // Back must not lead to a step that is done. Only then the page loads the new time.
        if (steps && stepOf(window.history.state)) await new Promise(done => {
          window.addEventListener("popstate", done, { once: true });
          window.history.go(-stepOf(window.history.state));
        });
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

  useEffect(() => {
    if (selected) detailsHeading.current?.focus();
    else if (previousSelection.current) pickerHeading.current?.focus();
    previousSelection.current = selected;
  }, [selected, verifyingEmail]);
  // The button that opened this step is gone, so the keyboard goes on here.
  // The switch stands somewhere else in the other view. The keyboard goes along.
  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    frame.current?.querySelector<HTMLButtonElement>('[aria-label="View"] [aria-pressed="true"]')?.focus();
  }, [view]);
  // Every step of a guest is one step of the browser's Back button. What was typed stays.
  const steps = !reschedule?.bookingId, step = !selected ? 0 : verifyingEmail ? 2 : 1, chosenBefore = useRef<string | null>(null);
  if (selected) chosenBefore.current = selected;
  const stepOf = (state: unknown) => Number((state as { bookingStep?: number } | null)?.bookingStep ?? 0);
  useEffect(() => {
    if (!steps) return;
    const now = stepOf(window.history.state);
    for (let next = now + 1; next <= step; next++) window.history.pushState({ bookingStep: next }, "");
    // The chosen time was taken, for example, so the page went back by itself.
    if (step < now) window.history.go(step - now);
  }, [steps, step]);
  useEffect(() => {
    if (!steps) return;
    const follow = (event: PopStateEvent) => {
      const next = stepOf(event.state);
      setSubmitError(""); setCodeNote("");
      setSelected(now => next ? now ?? chosenBefore.current : null);
      if (next < 2) { setVerifyingEmail(false); setVerificationCode(""); }
    };
    window.addEventListener("popstate", follow);
    return () => {
      window.removeEventListener("popstate", follow);
      // Closed in the middle, on the same page.
      if (stepOf(window.history.state)) window.history.go(-stepOf(window.history.state));
    };
  }, [steps]);
  const moving = Boolean(reschedule);
  useEffect(() => { if (moving) pickerHeading.current?.focus(); }, [moving]);
  const formStep = reschedule
    ? { heading: "Confirm your new time", submit: "Confirm new time", pending: "Moving…" }
    : verifyingEmail
      ? { heading: "Check your email", submit: "Book meeting", pending: "Booking…" }
      : requiresCode || people.length ? { heading: "Your details", submit: "Send email code", pending: "Sending code…" }
        : { heading: "Your details", submit: "Book meeting", pending: "Booking…" };

  const paused = !reschedule && requiresCode && !canSendEmail;
  // When the clocks go back an hour comes twice. Then the time says which one.
  const timeWords = (start: string, among: string[]) => {
    const text = (value: string) => formatTimeInTimezone(new Date(value), timezone, h24), own = text(start);
    return among.some(other => other !== start && text(other) === own) ? `${own} (${/GMT[^)]*/.exec(zoneName(timezone, new Date(start)))?.[0] ?? timezone})` : own;
  };
  const chosen = selected && { start: new Date(selected), end: new Date(Date.parse(selected) + durationMinutes * 60_000) };
  const zone = mounted && !paused && <li data-zone=""><Globe aria-hidden />
    {reschedule || selected ? <span>{zoneName(timezone, chosen ? chosen.start : undefined)}</span>
      : <SearchSelect id={`${idPrefix}-timezone`} label="Time zone" value={timezone} options={zonesWith(timezone)} onChange={chooseTimezone} />}
  </li>;
  const clockSwitch = <Pair label="Clock" value={clock} onChange={setClock} options={[{ value: "12", label: "12h", name: "12-hour clock" }, { value: "24", label: "24h", name: "24-hour clock" }]} />;
  const viewSwitch = roomy && <Pair label="View" value={view} options={[{ value: "month", label: <CalendarDays aria-hidden />, name: "Month" }, { value: "week", label: <CalendarRange aria-hidden />, name: "Week" }]}
    onChange={next => {
      if (next === "week" && shown) setDate(shown);
      if (next === "month") setMonth(date.slice(0, 7));
      setPreferred(next);
      switched.current = true;
      if (next === "week" && shown) setMonth(shown.slice(0, 7));
    }} />;
  const firstLoad = loading && !Object.keys(months).length;
  const waiting = firstLoad && <LogoLoader size="small" label="Loading times" mark={logo ? <img src={logo} alt="" /> : <ProductMark />} />;
  const problem = availabilityError ? <div data-booking-note="">
    <ErrorField>{availabilityError}</ErrorField>
    <Button type="button" variant="secondary" onClick={refresh}>Try again</Button>
  </div> : null;
  const taken = submitError && <ErrorField>{submitError}</ErrorField>;
  const calendar = mounted && <BookingCalendar month={month} days={visible} date={view === "week" ? date : shown} availableDates={freeDays} loading={loading || Boolean(availabilityError)} min={today} max={maximumDate} small={view === "week"}
    onMonth={value => { setMonth(value); setSelected(null); setAvailabilityError(""); }}
    onDate={(day, pressed) => {
      chooseDate(day);
      // Where the times stand below the month, a press brings them into view.
      const list = times.current;
      if (!pressed || !list) return;
      const { top, bottom } = list.getBoundingClientRect();
      if (top > innerHeight - 160 || bottom < 0) list.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }}>{view === "month" && viewSwitch}</BookingCalendar>;

  const picker = view === "week" && mounted ? <div data-week-part="">
    <div data-week-bar="">
      <h3 aria-live="polite">{weekWords(week)}</h3>
      <Tip label="Previous 7 days"><Button type="button" variant="secondary" aria-label="Previous 7 days" disabled={week[0] <= today} onClick={() => chooseWeek(-1)}><ChevronLeft aria-hidden /></Button></Tip>
      <Tip label="Next 7 days"><Button type="button" variant="secondary" aria-label="Next 7 days" disabled={Boolean(maximumDate && addDays(week[0], 7) > maximumDate)} onClick={() => chooseWeek(1)}><ChevronRight aria-hidden /></Button></Tip>
      <div>{clockSwitch}{viewSwitch}</div>
    </div>
    {taken}
    <div data-week-stage="">
      <BookingWeek dates={week} free={free} timezone={timezone} durationMinutes={durationMinutes} h24={h24} loading={loading} entry={date} onChoose={choose} />
      {waiting && <div data-week-over="">{waiting}</div>}
      {problem ? <div data-week-over="">{problem}</div> : !loading && !week.some(day => free[day]?.length) && <div data-week-over=""><div data-booking-note="" role="status">
        <p>Nothing is free in these 7 days.</p>
        {ahead(week[6]) ? <Button type="button" variant="secondary" onClick={() => jump(ahead(week[6])!)}>Show the next free day</Button>
          : !(maximumDate && addDays(week[0], 7) > maximumDate) && <Button type="button" variant="secondary" onClick={() => chooseWeek(1)}>Show the next 7 days</Button>}
      </div></div>}
    </div>
  </div> : <>
    <div data-month-part="">{calendar}</div>
    <section ref={times} aria-label="Free times" data-times="" aria-busy={loading}>
      <div data-times-head="">
        <h3>{shown && <><span aria-hidden>{shortDay(shown)}</span><span className="sr-only">{formatDay(shown)}</span></>}</h3>
        {mounted && clockSwitch}
      </div>
      {taken}
      {waiting ? <div data-times-wait="">{waiting}</div> : problem ?? (loading ? <p className="sr-only">Loading times…</p>
        : slots.length > 0 ? <div data-times-list="" key={shown}>
          {slots.map(slot => { const words = timeWords(slot, slots); return <Button key={slot} type="button" variant="secondary" aria-label={`Choose ${words}`} onClick={() => choose(slot, shown)}>{words}</Button>; })}
        </div>
        : mounted && <div data-booking-note="">
          <p>No free days this month.</p>
          {ahead(`${month}-31`) ? <Button type="button" variant="secondary" onClick={() => jump(ahead(`${month}-31`)!)}>Show the next free day</Button>
            : !(maximumDate && month >= maximumDate.slice(0, 7)) && <Button type="button" variant="secondary" onClick={() => setMonth(shiftMonth(month, 1))}>Show next month</Button>}
        </div>)}
    </section>
  </>;

  const small = view === "week" && !selected && calendar;
  return (
    <div ref={frame}>
      <BookingCard about={about} view={view} step={selected || paused ? "form" : "pick"} zone={zone} aside={<>{small}{about && aside}</>}
        label={reschedule ? "Choose a new time" : "Book a meeting"}
        when={chosen && <><strong>{formatDay(getDateInTimezone(chosen.start, timezone))}</strong>{formatTimeSpan(chosen.start, chosen.end, timezone, h24)}</>}>
        {paused ? <div data-booking-step="">
          <h2>Online booking is paused</h2>
          <p>We can’t send emails right now, so no meeting can be confirmed here. Contact {hostName} to agree on a time, or try again later.</p>
        </div> : <>
          <h2 ref={pickerHeading} tabIndex={-1} className="sr-only" hidden={Boolean(selected)}>Choose a date and time</h2>
          {!selected && !about && mounted && <p data-zone-line="">Times are in {zoneName(timezone)}.</p>}
          {!selected ? picker : (
        <form data-form="" data-booking-step="" method="post" onSubmit={submitBooking}>
          <h2 ref={detailsHeading} tabIndex={-1}>{formStep.heading}</h2>
          {!about && <p data-note=""><strong>{formatInstant(new Date(selected), timezone, h24)}</strong><br />{zoneName(timezone, new Date(selected))} · {durationMinutes} minutes</p>}
          {!reschedule && !verifyingEmail && <>
            <Input id={`${idPrefix}-name`} label="Your name" name="name" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required />
            <Input id={`${idPrefix}-email`} label="Email" name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} disabled={submitPending} hint={requiresCode || people.length || !canSendEmail ? undefined : "We send the booking to this address."} required />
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
            {bringsOthers && canSendEmail && <PeopleFields people={people} set={setPeople} max={5} disabled={submitPending} note="We send a code to your own address first." />}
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
            <Button type="button" variant="secondary" disabled={submitPending} onClick={() => {
              setSubmitError("");
              if (steps && stepOf(window.history.state) === step) return window.history.back();
              if (!verifyingEmail) return setSelected(null);
              setVerifyingEmail(false); setVerificationCode(""); setCodeNote("");
            }}><ArrowLeft aria-hidden />Back</Button>
          </div>
        </form>
          )}
          {!about && aside}
        </>}
      </BookingCard>
    </div>
  );
}
