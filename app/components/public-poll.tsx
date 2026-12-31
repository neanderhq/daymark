"use client";

import { useEffect, useState, type FormEvent } from "react";

import { Clock, MapPin } from "lucide-react";
import { Checkbox } from "../../components/ui/checkbox";
import { Place } from "./booking-detail";
import { PublicLoader } from "./page-loader";
import { PublicPage } from "./public-page";
import { Button, ErrorField, Field, Input, SearchSelect, Status } from "./ui";
import { zones, zonesWith } from "./zones";
import { formatInstant, zoneName } from "../../server/timezone";

type PublicPollOption = {
  id: string;
  startUtc: string;
};

type PublicPollVote = {
  name: string;
  optionIds: string[];
};

type PublicPollData = {
  title: string;
  description: string | null;
  location: string | null;
  durationMinutes: number;
  showVotes: boolean;
  status: "open" | "closed";
  options: PublicPollOption[];
  votes: PublicPollVote[];
  votesTruncated: boolean;
  canSendCode: boolean;
  booking: { startUtc: string; status: "active" | "cancelled" } | null;
};

async function readError(response: Response, fallback: string): Promise<string> {
  const result = (await response.json().catch(() => ({}))) as { error?: string };
  return typeof result.error === "string" && result.error ? result.error : fallback;
}

export function PublicPoll({ token, logo }: { token: string; logo?: string | null }) {
  const [poll, setPoll] = useState<PublicPollData | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [retryKey, setRetryKey] = useState(0);
  const [timezone, setTimezone] = useState("UTC");
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeRequested, setCodeRequested] = useState(false);
  const [codeNote, setCodeNote] = useState("");
  const [resendWait, setResendWait] = useState(0);
  const [voteError, setVoteError] = useState("");
  const [votePending, setVotePending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [changed, setChanged] = useState(false);

  useEffect(() => {
    const detectedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zones.some(zone => zone.value === detectedTimezone)) setTimezone(detectedTimezone);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    setNotFound(false);

    async function loadPoll() {
      try {
        const response = await fetch(`/api/public/polls/${encodeURIComponent(token)}`, {
          signal: controller.signal,
        });
        if (response.status === 404) {
          setNotFound(true);
          setPoll(null);
          return;
        }
        if (!response.ok) throw new Error(await readError(response, "This poll couldn’t be loaded."));
        const result = (await response.json()) as PublicPollData;
        if (!Array.isArray(result.options) || !Array.isArray(result.votes)) {
          throw new Error("This poll couldn’t be loaded.");
        }
        setPoll(result);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLoadError(error instanceof Error && error.message
          ? error.message
          : "This poll couldn’t be loaded. Check your connection and try again.");
      }
    }

    void loadPoll();
    return () => controller.abort();
  }, [retryKey, token]);

  useEffect(() => {
    if (resendWait <= 0) return;
    const timer = setTimeout(() => setResendWait(resendWait - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendWait]);

  function toggleOption(optionId: string) {
    setSelectedOptionIds((current) => current.includes(optionId)
      ? current.filter((selectedId) => selectedId !== optionId)
      : [...current, optionId]);
    setVoteError("");
  }

  async function requestCode(again = false) {
    setVotePending(true);
    setCodeNote("");
    setVoteError("");
    try {
      const response = await fetch(`/api/public/polls/${encodeURIComponent(token)}/vote/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (!response.ok) {
        setVoteError(await readError(response, "The confirmation code couldn’t be requested. Try again."));
        return;
      }
      setCodeRequested(true);
      setResendWait(30);
      if (again) { setCode(""); setCodeNote("We sent a new code. Older codes no longer work."); }
    } catch {
      setVoteError("The confirmation code couldn’t be requested. Check your connection and try again.");
    } finally {
      setVotePending(false);
    }
  }

  async function submitVote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!poll || poll.status !== "open" || votePending) return;
    if (selectedOptionIds.length === 0) {
      setVoteError("Choose at least one time that works for you.");
      return;
    }
    if (!codeRequested) {
      await requestCode();
      return;
    }

    setVotePending(true);
    setVoteError("");
    try {
      const response = await fetch(`/api/public/polls/${encodeURIComponent(token)}/vote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, email, optionIds: selectedOptionIds, timezone, code: code.trim() }),
      });
      if (!response.ok) {
        setVoteError(await readError(response, "Your vote couldn’t be submitted. Please try again."));
        return;
      }
      setChanged(response.status === 200);
      setSubmitted(true);
      setCode("");
      setCodeRequested(false);
      setCodeNote("");
      setResendWait(0);
      setRetryKey((current) => current + 1);
    } catch {
      setVoteError("Your vote couldn’t be submitted. Check your connection and try again.");
    } finally {
      setVotePending(false);
    }
  }

  if (notFound) return <PublicPage title="This poll link isn’t valid" note="Check that you copied the whole link, or ask the person who sent it for a new one." />;
  if (!poll) return loadError
    ? <PublicPage title="This poll could not be opened" note={loadError}><div><Button type="button" variant="secondary" onClick={() => setRetryKey((current) => current + 1)}>Try again</Button></div></PublicPage>
    : <PublicLoader label="Loading poll" logo={logo} />;

  const isOpen = poll.status === "open", voting = isOpen && !submitted && poll.canSendCode;
  const when = (start: string) => formatInstant(new Date(start), timezone);
  const zone = <Field id="poll-timezone" label="Time zone"><SearchSelect id="poll-timezone" label="Time zone" value={timezone} options={zonesWith(timezone)} onChange={setTimezone} /></Field>;
  const option = ({ id, startUtc }: PublicPollOption) => {
    const voters = poll.showVotes ? poll.votes.filter((vote) => vote.optionIds.includes(id)) : [];
    const words = <span data-grow=""><strong><time dateTime={startUtc}>{when(startUtc)}</time></strong>
      {poll.showVotes && <span>{voters.length ? voters.map((voter) => voter.name).join(", ") : "No votes yet"}</span>}</span>;
    const booked = poll.booking?.status === "active" && poll.booking.startUtc === startUtc;
    return <li key={id}>{voting
      ? <label data-tick="" htmlFor={`poll-option-${id}`}><Checkbox id={`poll-option-${id}`} aria-label={`Select ${when(startUtc)}`} checked={selectedOptionIds.includes(id)} disabled={votePending} onCheckedChange={() => toggleOption(id)} />{words}</label>
      : <>{words}{booked && <Status tone="success">Booked</Status>}{submitted && selectedOptionIds.includes(id) && <Status tone="info">Your vote</Status>}</>}</li>;
  };

  return <PublicPage title={poll.title} status={!isOpen && <Status tone="neutral">Voting is closed</Status>} facts={<>
    <ul data-public-facts=""><li><Clock aria-hidden />{poll.durationMinutes} minutes</li>{poll.location && <li><MapPin aria-hidden /><Place place={poll.location} /></li>}</ul>
    {poll.description && <p data-prewrap="">{poll.description}</p>}
  </>}>
    {submitted && <section data-panel="" data-widget="" aria-label="Your vote">
      <p role="status"><strong>{changed ? "Your vote is changed." : "Your vote is in. Thanks for helping find a time."}</strong></p>
      {isOpen && <div><Button type="button" variant="secondary" onClick={() => setSubmitted(false)}>Change my vote</Button></div>}
    </section>}
    {!isOpen && <section data-panel="" data-widget="" aria-label="Result">
      <h2>{!poll.booking ? "No time was booked" : poll.booking.status === "cancelled" ? "The meeting was cancelled" : when(poll.booking.startUtc)}</h2>
      {poll.booking && <p>{poll.booking.status === "cancelled" ? `It was planned for ${when(poll.booking.startUtc)}, ${zoneName(timezone)}.` : zoneName(timezone, new Date(poll.booking.startUtc))}</p>}
    </section>}
    <form data-panel="" data-widget="" onSubmit={submitVote} aria-busy={votePending}>
      <h2>{voting ? "Which times work for you?" : "Offered times"}</h2>
      {isOpen && !poll.canSendCode && <p data-note="">Voting is paused because we can’t send emails right now. Try again later, or tell the person who sent you this poll.</p>}
      {voting && <p>Pick all that work. Voted before? Use the same email, and this vote replaces the old one.</p>}
      {zone}
      {poll.votesTruncated && <p>Only the first 100 voters are shown.</p>}
      <ul data-panel-list="" data-votes="">{poll.options.map(option)}</ul>
      {voting && <>
        <Input id="poll-invitee-name" label="Your name" autoComplete="name" maxLength={80} required value={name} onChange={(event) => setName(event.target.value)} />
        <Input id="poll-invitee-email" label="Email address" type="email" autoComplete="email" maxLength={254} required value={email} readOnly={votePending}
          onChange={(event) => { setEmail(event.target.value); setCode(""); setCodeRequested(false); setCodeNote(""); setResendWait(0); setVoteError(""); }} />
        {codeRequested && <>
          <Input id="poll-vote-code" label="Email code" autoComplete="one-time-code" inputMode="numeric" maxLength={12} spellCheck={false} required value={code} onChange={(event) => setCode(event.target.value)}
            hint={`Six digits. We sent them to ${email}. They work for 15 minutes.`} />
          <p>No email? Check your spam folder.{" "}
            <button type="button" data-link="" disabled={votePending || resendWait > 0} onClick={() => void requestCode(true)}>{resendWait > 0 ? `Send again in ${resendWait} s` : "Send again"}</button></p>
          <p role="status">{codeNote}</p>
        </>}
        {voteError && <ErrorField>{voteError}</ErrorField>}
        <div data-form-actions="">
          <Button type="submit" disabled={votePending}>{codeRequested ? "Submit vote" : "Email me a code"}</Button>
        </div>
      </>}
    </form>
  </PublicPage>;
}
