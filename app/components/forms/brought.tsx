"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { LogOut, Plus, X } from "lucide-react";
import { Button as IconButton } from "../../../components/ui/button";
import { Input as TextField } from "../../../components/ui/input";
import { Confirm } from "../confirm-action";
import { FormWindow, useSave } from "../form-drawer";
import { send, words } from "../send";
import { Tip } from "../tip";
import { Button, Input } from "../ui";

/** The email addresses of people who come along, one line each. */
export function PeopleFields({ people, set, max, disabled, note }: { people: string[]; set: (people: string[]) => void; max: number; disabled?: boolean; /** Said as soon as somebody is added. */ note?: string }) {
  const id = useId(), list = useRef<HTMLDivElement>(null), entry = useRef<number | null>(null);
  // The keyboard goes to the new line, or to the one that took the place of a removed one.
  useEffect(() => {
    if (entry.current === null) return;
    const fields = list.current?.querySelectorAll("input"), at = entry.current;
    entry.current = null;
    if (fields?.length) fields[Math.min(at, fields.length - 1)].focus(); else list.current?.querySelector<HTMLElement>("[data-add]")?.focus();
  }, [people.length]);
  return <div ref={list} role="group" aria-labelledby={id} data-field="" data-brought="">
    <span id={id}>Others who come with you</span>
    <p>They get the emails about this meeting, and nothing else.{note && people.length > 0 && ` ${note}`}</p>
    {people.map((email, index) => <div key={index} data-attendee="">
      <TextField aria-label={`Email of person ${index + 1}`} placeholder="Email address" type="email" required maxLength={254} autoComplete="off" disabled={disabled} value={email} onChange={({ target }) => set(people.map((old, at) => at === index ? target.value : old))} />
      <Tip label="Remove"><IconButton type="button" variant="ghost" size="icon" disabled={disabled} aria-label={`Remove person ${index + 1}`} onClick={() => { entry.current = index; set(people.filter((_, at) => at !== index)); }}><X aria-hidden /></IconButton></Tip>
    </div>)}
    {people.length < max ? <div><Button type="button" variant="secondary" data-add="" disabled={disabled} onClick={() => { entry.current = people.length; set([...people, ""]); }}><Plus aria-hidden />{people.length ? "Add another person" : "Add people"}</Button></div>
      : <p>{max === 1 ? "This is the last place." : `Up to ${max} people can be added${max < 5 ? " now" : ""}.`}</p>}
  </div>;
}

/** On the guest's own page: who comes along, and changing that. */
export function BroughtPeople({ token, people, canAdd, canRemove, max, guestEmail }: { token: string; people: { email: string; /** The latest email did not go out. */ missed: boolean }[]; canAdd: boolean; canRemove: boolean; max: number; guestEmail: string }) {
  const router = useRouter(), [adding, setAdding] = useState(false), [removing, setRemoving] = useState<string>();
  if (!people.length && !canAdd) return null;
  return <section data-brought-list="" aria-label="Others who come with you">
    <h3>Others who come with you</h3>
    {people.length > 0 ? <ul aria-live="polite">{people.map(({ email, missed }) => <li key={email}><span>{email}{missed && <small>Our latest email didn’t go out to them. Forward yours, or tell them yourself.</small>}</span>
      {canRemove && <Tip label="Take off"><IconButton type="button" variant="ghost" size="icon" aria-label={`Take off ${email}`} onClick={() => setRemoving(email)}><X aria-hidden /></IconButton></Tip>}</li>)}</ul>
      : <p>Nobody yet.</p>}
    {canAdd && people.length < max && <div><Button type="button" variant="secondary" onClick={() => setAdding(true)}><Plus aria-hidden />Add people</Button></div>}
    {adding && <AddPeople token={token} max={max - people.length} guestEmail={guestEmail} close={() => setAdding(false)} />}
    <Confirm open={!!removing} title="Take this person off?" action="Take off" keep="Keep them" onClose={() => setRemoving(undefined)}
      description={`${removing ?? ""} gets no more emails about this meeting. We don’t tell them, so let them know yourself.`}
      onConfirm={async () => { await send(`/api/public/bookings/${token}/people`, "DELETE", { email: removing }); router.refresh(); }} />
  </section>;
}

function AddPeople({ token, max, guestEmail, close }: { token: string; max: number; guestEmail: string; close: () => void }) {
  const router = useRouter(), [people, setPeople] = useState([""]), [asked, setAsked] = useState(false), [code, setCode] = useState(""), [wait, setWait] = useState(0), [note, setNote] = useState("");
  useEffect(() => {
    if (!wait) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  const submit = async (again = false) => {
    const answer = await send<{ verificationRequired?: boolean }>(`/api/public/bookings/${token}/people`, "POST", { people, ...(again ? { resendCode: true } : asked ? { verificationCode: code.trim() } : {}) }, "They could not be added. Try again.");
    if (answer.verificationRequired) { setAsked(true); setWait(30); if (again) { setCode(""); setNote("We sent a new code. Older codes no longer work."); } return; }
    close(); router.refresh();
  };
  const save = useSave(() => submit());
  async function again() { save.clear(); try { await submit(true); } catch (error) { setNote(words(error)); } }
  return <FormWindow open close={close} title={asked ? "Check your email" : "Add people"} save={save} unsaved={people.some(Boolean)} action={"Add people"} pending="One moment…"
    description={asked ? `We sent a code to ${guestEmail}. It works for 10 minutes. The people are added when you enter it.` : undefined}>
    {asked ? <>
      <Input id="people-code" label="Email code" hint="Six digits" autoComplete="one-time-code" inputMode="numeric" maxLength={12} spellCheck={false} autoFocus value={code} onChange={({ target }) => { save.clear(); setCode(target.value); }} required />
      <p>No email? Check your spam folder. <button type="button" data-link="" disabled={save.saving || wait > 0} onClick={() => void again()}>{wait > 0 ? `Send again in ${wait} s` : "Send again"}</button></p>
      <p role="status">{note}</p>
    </> : <PeopleFields people={people} set={next => { save.clear(); setPeople(next); }} max={max} disabled={save.saving} />}
  </FormWindow>;
}

export function LeaveMeeting({ token, guest }: { token: string; guest: string }) {
  const router = useRouter(), [asking, setAsking] = useState(false);
  return <><Button type="button" variant="secondary" onClick={() => setAsking(true)}><LogOut aria-hidden />Take me off</Button>
    <Confirm open={asking} title="Take yourself off this meeting?" action="Take me off" keep="Stay in it" onClose={() => setAsking(false)}
      description={`You get no more emails about it, and ${guest} can’t add you again. The meeting still takes place for the others.`}
      onConfirm={async () => { await send(`/api/public/brought/${token}`, "DELETE"); router.refresh(); }} /></>;
}
