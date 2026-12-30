"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Plus, SearchX, Users } from "lucide-react";
import { Input as SearchField } from "../../../components/ui/input";
import { formatInstant, formatSpan, zoneName } from "../../../server/timezone";
import { PageHeading, PanelHeading } from "../app-shell";
import { BookingStatus, Facts, type BookingRecord } from "../booking-detail";
import { Confirm } from "../confirm-action";
import { FormWindow, useSave } from "../form-drawer";
import { InitialsAvatar } from "../initials-avatar";
import { notify } from "../notices";
import { Pages } from "../pages";
import { RowMenu } from "../row-menu";
import { send } from "../send";
import { SidePanel } from "../side-panel";
import { Button, EmptyState, Input } from "../ui";

export type ContactRecord = { id: string; name: string; email: string; timezone: string | null; bookings: number; last: string | null };
type Card = Pick<ContactRecord, "id" | "name" | "email">;
const pageSize = 20;

function ContactForm({ contact, close }: { contact?: Card; close: () => void }) {
  const router = useRouter(), start = { name: contact?.name ?? "", email: contact?.email ?? "" };
  const [form, setForm] = useState(start);
  const set = (change: Partial<Card>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    await send(contact ? `/api/contacts/${contact.id}` : "/api/contacts", contact ? "PUT" : "POST", form);
    close(); notify(contact ? "Contact saved." : "Contact added."); router.refresh();
  });
  return <FormWindow open close={close} title={contact ? "Edit contact" : "Add a contact"} description={contact ? undefined : "Guests who book with you are added automatically."} save={save}
    unsaved={form.name !== start.name || form.email !== start.email} action={contact ? "Save" : "Add contact"} shown={["email"]}>
    <Input id="contact-name" label="Name" autoComplete="off" maxLength={80} required value={form.name} onChange={({ target }) => set({ name: target.value })} />
    <Input id="contact-email" label="Email address" type="email" autoComplete="off" maxLength={254} required error={save.errorFor("email")} value={form.email} onChange={({ target }) => set({ email: target.value })} />
  </FormWindow>;
}

function DeleteContact({ contact, onClose, after }: { contact?: Card; onClose: () => void; after: () => void }) {
  return <Confirm open={!!contact} title={`Delete ${contact?.name ?? "this contact"}?`} description="Their meetings with you stay in Bookings." action="Delete contact" onClose={onClose}
    onConfirm={async () => { await send(`/api/contacts/${contact!.id}`, "DELETE"); notify("Contact deleted."); after(); }} />;
}

export function Contacts({ contacts, timezone }: { contacts: ContactRecord[]; timezone: string }) {
  const router = useRouter(), creating = useSearchParams().has("new");
  const [query, setQuery] = useState(""), [page, setPage] = useState(1), [editing, setEditing] = useState<Card>(), [removing, setRemoving] = useState<Card>();
  const parts = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = contacts.filter(({ name, email }) => parts.every(part => `${name} ${email}`.toLowerCase().includes(part)));
  const at = Math.min(page, Math.max(1, Math.ceil(found.length / pageSize)));
  return <>
    <PageHeading title="Contacts" description={`Everybody who met you or will. Times are in ${zoneName(timezone)}.`}>
      <Button type="button" onClick={() => window.history.pushState(null, "", "/dashboard/contacts?new")}><Plus aria-hidden />Add contact</Button>
    </PageHeading>
    {contacts.length > 0 && <div data-list-tools=""><label data-list-search=""><span className="sr-only">Search contacts</span>
      <SearchField type="search" placeholder="Search by name or email" maxLength={100} value={query} onChange={({ target }) => { setQuery(target.value); setPage(1); }} /></label></div>}
    <div data-table-frame="" data-list="" role="region" aria-label="Contacts">
      <table>
        <thead><tr>
          <th scope="col" data-list-count="">{found.length.toLocaleString("en")} {found.length === 1 ? "contact" : "contacts"}</th>
          <th scope="col">Meetings</th><th scope="col" data-wide="">Latest meeting</th><th scope="col" data-wide="">Time zone</th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>{found.slice((at - 1) * pageSize, at * pageSize).map(contact => <tr key={contact.id}>
          <td><div data-person=""><InitialsAvatar id={contact.email} name={contact.name} size="small" /><div><Link data-row-open="" href={`/dashboard/contacts/${contact.id}`}>{contact.name}</Link><span>{contact.email}</span></div></div></td>
          <td>{contact.bookings || "None"}</td>
          <td data-wide="">{contact.last ? formatInstant(new Date(contact.last), timezone) : "None yet"}</td>
          <td data-wide="">{contact.timezone ? zoneName(contact.timezone) : "Not known"}</td>
          <td data-menu=""><RowMenu name={contact.name} actions={[{ label: "Open", href: `/dashboard/contacts/${contact.id}` }, { label: "Edit", onSelect: () => setEditing(contact) }, { label: "Delete contact", destructive: true, onSelect: () => setRemoving(contact) }]} /></td>
        </tr>)}</tbody>
      </table>
      {!found.length && (contacts.length ? <EmptyState icon={<SearchX aria-hidden="true" />} title="Nobody matches" description="Try another name or email address."><Button type="button" variant="secondary" onClick={() => setQuery("")}>Clear search</Button></EmptyState>
        : <EmptyState icon={<Users aria-hidden="true" />} title="No contacts yet" description="Guests show up here once they book. You can also add people yourself." />)}
    </div>
    <Pages page={at} pageSize={pageSize} total={found.length} onPage={setPage} />
    {(creating || editing) && <ContactForm key={editing?.id ?? "new"} contact={editing} close={() => { setEditing(undefined); if (creating) window.history.replaceState(null, "", "/dashboard/contacts"); }} />}
    <DeleteContact contact={removing} onClose={() => setRemoving(undefined)} after={() => router.refresh()} />
  </>;
}

export function ContactDetail({ contact, meetings, total, timezone }: { contact: Card & { timezone: string | null }; meetings: BookingRecord[]; total: number; timezone: string }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false), [removing, setRemoving] = useState(false);
  return <>
    <PageHeading title={contact.name}>
      <Button type="button" variant="secondary" onClick={() => setEditing(true)}>Edit</Button>
      <RowMenu name={contact.name} actions={[{ label: "Delete contact", destructive: true, onSelect: () => setRemoving(true) }]} />
    </PageHeading>
    <div data-with-side="">
      <section data-panel="" aria-labelledby="meetings-title">
        <PanelHeading id="meetings-title" title="Meetings" description={`In ${zoneName(timezone)}.`} />
        {meetings.length ? <ul data-panel-list="">{meetings.map(meeting => <li key={meeting.id} data-pressable="">
          <div data-grow=""><Link data-row-open="" href={`/dashboard/bookings/${meeting.id}`}>{meeting.title}</Link><span>{formatSpan(new Date(meeting.start), new Date(meeting.end), timezone)}</span></div><BookingStatus state={meeting.state} />
        </li>)}</ul> : <EmptyState title="No meetings yet" description="Meetings with this person show up here." />}
        {total > meetings.length && <p data-panel-foot=""><Link data-link="" href={`/dashboard/bookings?view=past&q=${encodeURIComponent(contact.email)}`}>See all {total} in Bookings</Link></p>}
      </section>
      <SidePanel title="About this person">
        <InitialsAvatar id={contact.email} name={contact.name} />
        <Facts items={[["Email", <a key="mail" data-link="" href={`mailto:${contact.email}`}>{contact.email}</a>], ["Time zone", contact.timezone ? zoneName(contact.timezone) : "Not known"], ["Meetings", String(total)]]} />
      </SidePanel>
    </div>
    {editing && <ContactForm contact={contact} close={() => setEditing(false)} />}
    <DeleteContact contact={removing ? contact : undefined} onClose={() => setRemoving(false)} after={() => { router.push("/dashboard/contacts"); router.refresh(); }} />
  </>;
}
