"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowRightLeft, CalendarX2, Plus, ShieldCheck, UserRound } from "lucide-react";
import { formatInstant, formatSpan } from "../../../server/timezone";
import { PanelHeading } from "../app-shell";
import { ChoiceCards } from "../choice-cards";
import { Confirm } from "../confirm-action";
import { CopyButton, copyLink } from "../copy-button";
import { FormWindow, useSave } from "../form-drawer";
import { InitialsAvatar } from "../initials-avatar";
import { notify } from "../notices";
import { RowMenu } from "../row-menu";
import { send, words } from "../send";
import { Button, Choice, ErrorField, Field, SearchSelect, Status, TextArea } from "../ui";

type Role = "admin" | "member";
type Person = { id: string; name: string; email: string; role: Role; pages: number; active: boolean };
type Invitation = { id: string; email: string; role: Role; link: string; sent: boolean; until: string; ended: boolean };
type Invited = { email: string; sent: boolean; link: string };
type Leaving = { name: string; pages: number; meetings: number; polls: number; hours: boolean; clashes: { id: string; title: string; start: string; end: string }[] };

const roles = { admin: "Admin", member: "Member" };
const roleCards = [
  { value: "member", label: "Member", note: "Takes meetings", icon: UserRound },
  { value: "admin", label: "Admin", note: "Also runs the workspace", icon: ShieldCheck },
];
const some = (total: number, one: string) => `${total} ${one}${total === 1 ? "" : "s"}`;
const list = (parts: string[]) => parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

function Invite({ canEmail, close }: { canEmail: boolean; close: () => void }) {
  const router = useRouter(), [emails, setEmails] = useState(""), [role, setRole] = useState<string>("member"), [links, setLinks] = useState<Invited[]>();
  const save = useSave(async () => {
    const { invited } = await send<{ invited: Invited[] }>("/api/people/invitations", "POST", { emails: emails.split(/[\s,;]+/).filter(Boolean), role }, "The invitations could not be made. Try again.");
    router.refresh();
    const unsent = invited.filter(({ sent }) => !sent);
    if (unsent.length) return setLinks(unsent);
    close(); notify(invited.length === 1 ? "Invitation sent." : `${invited.length} invitations sent.`);
  });
  if (links) return <FormWindow open close={close} title={links.length === 1 ? "Pass this link on" : "Pass these links on"} unsaved={false} only action="Done" save={{ ...save, submit: async event => { event?.preventDefault(); close(); } }}
    description={`${canEmail ? "The email could not be sent" : "This app can’t send emails yet"}, so send ${links.length === 1 ? "the link" : "each person their own link"} yourself. It works once, for seven days.`}>
    <ul data-people-links="">{links.map(({ email, link }) => <li key={email}><span>{email}</span><CopyButton value={link} name={email} /></li>)}</ul>
  </FormWindow>;
  return <FormWindow open close={close} title="Invite people" description="They choose their own password and set their own hours." save={save} unsaved={!!emails.trim()} pending={canEmail ? "Sending…" : "One moment…"} action={canEmail ? "Send invitations" : "Make invitation links"} shown={["emails"]}>
    <TextArea id="invite-emails" label="Email addresses" rows={3} required autoFocus spellCheck={false} autoCapitalize="none" placeholder="sam@example.com" hint="Several at once: one on each line, or with commas." error={save.errorFor("emails")} value={emails} onChange={({ target }) => { save.clear(); setEmails(target.value); }} />
    <div data-field=""><span>Role</span><ChoiceCards legend="Role" options={roleCards} value={role} onChange={setRole} /></div>
  </FormWindow>;
}

/** Asks who takes over before the access ends, and shows what that person gets. */
function Leave({ person, others, me, timezone, canEmail, close }: { canEmail: boolean; person: Person; others: Person[]; me: string; timezone: string; close: () => void }) {
  const router = useRouter();
  const [to, setTo] = useState(others.length === 1 ? others[0].id : ""), [meetings, setMeetings] = useState("hand"), [work, setWork] = useState<Leaving>(), [problem, setProblem] = useState("");
  useEffect(() => {
    let current = true;
    setProblem("");
    send<Leaving>(`/api/people/${encodeURIComponent(person.id)}/leaving${to ? `?to=${encodeURIComponent(to)}` : ""}`, "GET", undefined, "What this person has could not be loaded. Close this window and try again.")
      .then(found => { if (current) setWork(found); }, error => { if (current) setProblem(words(error)); });
    return () => { current = false; };
  }, [person.id, to]);
  const next = others.find(({ id }) => id === to), nextName = !next ? "" : next.id === me ? "you" : next.name;
  const save = useSave(async () => {
    await send(`/api/people/${encodeURIComponent(person.id)}`, "DELETE", { to, meetings: work?.meetings ? meetings : "hand" }, "This did not work, and nothing changed. Try again.");
    close(); notify(`${person.name} can’t sign in any more. Their work is with ${nextName} now.`); router.refresh();
  });
  const options = others.map(({ id, name, email }) => ({ value: id, label: id === me ? `${name} (you)` : `${name}, ${email}` }));
  const has = work && [work.pages && some(work.pages, "event type"), work.meetings && some(work.meetings, "coming meeting"), work.polls && some(work.polls, "open poll")].filter(value => !!value) as string[];
  return <FormWindow open close={close} title={`Who takes over from ${person.name}?`} save={save} unsaved={false} action="Deactivate" pending="Handing over…" shown={["to"]}
    description={has ? has.length ? `${person.name} has ${list(has)}.` : `${person.name} has no event types and no coming meetings.` : problem ? "" : "Looking at what they have…"}>
    <Field id="leave-to" label="New host" error={save.errorFor("to")} hint={next && work && !work.hours ? `${next.id === me ? "You have" : `${next.name} has`} not set any hours yet. Until then the links offer no times.` : undefined}>
      {options.length > 8 ? <SearchSelect id="leave-to" label="New host" value={to} options={options} onChange={value => { save.clear(); setTo(value); }} />
        : <Choice id="leave-to" value={to} options={options} placeholder="Choose somebody" onChange={value => { save.clear(); setTo(value); }} />}
    </Field>
    {!!work?.clashes.length && to && <div data-clashes="" role="status">
      <strong>{work.clashes.length === 1 ? "1 meeting clashes" : `${work.clashes.length} meetings clash`} with one that {nextName} already {next?.id === me ? "have" : "has"}</strong>
      <ul>{work.clashes.slice(0, 5).map(meeting => <li key={meeting.id}><span>{meeting.title}</span>{formatSpan(new Date(meeting.start), new Date(meeting.end), timezone)}</li>)}</ul>
      {work.clashes.length > 5 && <p>and {work.clashes.length - 5} more</p>}
    </div>}
    {!!work?.meetings && <div data-field=""><span>Coming meetings</span>
      <ChoiceCards legend="Coming meetings" value={meetings} onChange={setMeetings} options={[
        { value: "hand", label: "Hand over", note: "At the same time and place", icon: ArrowRightLeft }, { value: "cancel", label: "Cancel", note: "Guests can book again", icon: CalendarX2 },
      ]} />
      <p>{canEmail ? "Every guest gets an email about it." : "This app can’t send emails yet, so tell the guests yourself."}</p></div>}
    <p data-field-note="">The links keep working, with the new host’s name, free times and questions. Past bookings, answers and contacts go to the new host too. {person.name} can’t sign in from now on.</p>
    {problem && <ErrorField>{problem}</ErrorField>}
  </FormWindow>;
}

export function People({ me, people, invited, timezone, canEmail }: { me: string; people: Person[]; invited: Invitation[]; timezone: string; canEmail: boolean }) {
  const router = useRouter();
  const [inviting, setInviting] = useState(false), [leaving, setLeaving] = useState<Person>(), [cancelling, setCancelling] = useState<Invitation>();
  const active = people.filter(person => person.active), lastAdmin = active.filter(({ role }) => role === "admin").length < 2;
  const run = (work: () => Promise<unknown>, done: string) => void work().then(() => { notify(done); router.refresh(); }, error => notify(words(error), "info"));
  const change = (person: Person, body: object, done: string) => run(() => send(`/api/people/${encodeURIComponent(person.id)}`, "PATCH", body), done);
  async function again(invitation: Invitation) {
    const { sent, link } = await send<Invited>(`/api/people/invitations/${invitation.id}`, "POST", undefined, "The invitation could not be sent. Try again.");
    if (sent) return notify(`Sent to ${invitation.email} again.`);
    copyLink(link);
  }
  const why = "This is the last admin. Make somebody else an admin first.";
  return <div data-panel="">
    <PanelHeading id="people-title" title={some(active.length, "person").replace("persons", "people")} description="Admins invite people and change the name, the logo and the emails."><Button type="button" onClick={() => setInviting(true)}><Plus aria-hidden />Invite people</Button></PanelHeading>
    <div data-list="" data-inset="" role="region" aria-labelledby="people-title">
      <table>
        <thead><tr><th scope="col">Name</th><th scope="col" data-wide="">Role</th><th scope="col">Status</th><th scope="col" data-wide="">Event types</th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {people.map(person => <tr key={person.id}>
            <td><div data-person=""><InitialsAvatar id={person.id} name={person.name} size="small" /><div><strong>{person.name}{person.id === me && " (you)"}</strong><span>{person.email}</span></div></div></td>
            <td data-wide="">{person.active ? roles[person.role] : "None"}</td>
            <td><Status tone={person.active ? "success" : "neutral"}>{person.active ? "Active" : "Deactivated"}</Status></td>
            <td data-wide="">{person.pages || "None"}</td>
            <td data-menu=""><RowMenu name={person.name} actions={person.active ? [
              person.role === "member" ? { label: "Make admin", onSelect: () => change(person, { role: "admin" }, `${person.name} is an admin now.`) }
                : { label: "Make member", onSelect: () => lastAdmin ? notify(why, "info") : change(person, { role: "member" }, `${person.name} is a member now.`) },
              person.id !== me && { label: "Deactivate", destructive: true, onSelect: () => setLeaving(person) },
            ] : [{ label: "Reactivate", onSelect: () => change(person, { active: true }, `${person.name} can sign in again, as a member.`) }]} /></td>
          </tr>)}
          {invited.map(invitation => <tr key={invitation.id}>
            <td><div data-person=""><InitialsAvatar id={invitation.email} name={invitation.email} size="small" /><div><strong>{invitation.email}</strong><span>{invitation.ended ? "The invitation has ended" : `${invitation.sent ? "Invited" : "Not sent by email"}, until ${formatInstant(new Date(invitation.until), timezone)}`}</span></div></div></td>
            <td data-wide="">{roles[invitation.role]}</td>
            <td><Status tone={invitation.ended ? "warning" : "info"}>{invitation.ended ? "Ended" : "Invited"}</Status></td>
            <td data-wide="">None</td>
            <td data-menu=""><RowMenu name={invitation.email} actions={[
              { label: canEmail ? "Send again" : "Renew and copy link", onSelect: () => void again(invitation).then(() => router.refresh(), error => notify(words(error), "info")) },
              !invitation.ended && { label: "Copy link", onSelect: () => copyLink(invitation.link) },
              { label: "Cancel invitation", destructive: true, onSelect: () => setCancelling(invitation) },
            ]} /></td>
          </tr>)}
        </tbody>
      </table>
    </div>
    {inviting && <Invite canEmail={canEmail} close={() => setInviting(false)} />}
    {leaving && <Leave person={leaving} others={active.filter(({ id }) => id !== leaving.id)} me={me} timezone={timezone} canEmail={canEmail} close={() => setLeaving(undefined)} />}
    <Confirm open={!!cancelling} title={`Cancel the invitation for ${cancelling?.email ?? ""}?`} description="The link stops working. You can invite them again." action="Cancel invitation" onClose={() => setCancelling(undefined)}
      onConfirm={async () => { await send(`/api/people/invitations/${cancelling!.id}`, "DELETE"); notify("Invitation cancelled."); router.refresh(); }} />
  </div>;
}
