"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { CalendarCheck, CalendarClock, Link2, Plus } from "lucide-react";
import { formatInstant } from "../../../server/timezone";
import { PageHeading } from "../app-shell";
import { ChoiceCards } from "../choice-cards";
import { Confirm } from "../confirm-action";
import { CopyButton, copyLink } from "../copy-button";
import { DurationField } from "../duration-field";
import { FormDrawer, useSave } from "../form-drawer";
import { notify } from "../notices";
import { OfferedTimes, firstOffers, readOffers } from "../offered-times";
import { Pages } from "../pages";
import { RecordDrawer } from "../record-drawer";
import { RowMenu } from "../row-menu";
import { send, SendError } from "../send";
import { Button, EmptyState, Input, Status, TextArea } from "../ui";

export type LinkRecord = {
  id: string; token: string; kind: "event_type" | "one_off"; status: "active" | "used"; title: string; times: number; createdAt: string;
  booking: { id: string; name: string; start: string; cancelled: boolean } | null;
};
const pageSize = 20;

export function BookingLinks({ links, timezone, origin, event }: { links: LinkRecord[]; timezone: string; origin: string; /** The event type a link for one booking is for. */ event: string }) {
  const router = useRouter(), wanted = useSearchParams().get("new");
  const [removing, setRemoving] = useState<LinkRecord>(), [page, setPage] = useState(1);
  const last = Math.max(1, Math.ceil(links.length / pageSize)), at = Math.min(page, last);
  const show = () => window.history.pushState(null, "", "/dashboard/links?new=times");
  const close = () => window.history.replaceState(null, "", "/dashboard/links");
  const create = <Button type="button" onClick={show}><Plus aria-hidden />New link</Button>;
  return <>
    <PageHeading title="Links" description="Links for one guest. Each can be booked once.">{create}</PageHeading>
    <div data-table-frame="" data-list="" role="region" aria-label="Links">
      <table>
        <thead><tr>
          <th scope="col" data-list-count="">{links.length.toLocaleString("en")} {links.length === 1 ? "link" : "links"}</th>
          <th scope="col" data-wide="">Booked by</th><th scope="col" data-wide="">Created</th><th scope="col">Status</th><th scope="col" data-link-column=""><span className="sr-only">Link</span></th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>{links.slice((at - 1) * pageSize, at * pageSize).map(link => <tr key={link.id}>
          <td><strong>{link.title}</strong><span>{link.kind === "event_type" ? "Any free time" : `${link.times} ${link.times === 1 ? "time" : "times"} offered`}</span></td>
          <td data-wide="">{link.booking ? <Link data-link="" href={`/dashboard/bookings/${link.booking.id}`}>{link.booking.name}<span>{formatInstant(new Date(link.booking.start), timezone)}</span></Link> : "Nobody yet"}</td>
          <td data-wide="">{formatInstant(new Date(link.createdAt), timezone)}</td>
          <td>{link.booking?.cancelled ? <Status tone="critical">Cancelled</Status> : link.status === "used" ? <Status tone="success">Booked</Status> : <Status tone="info">Not used yet</Status>}</td>
          <td data-link-column="">{link.status === "active" && <CopyButton icon name={link.title} value={`${origin}/link/${link.token}`} />}</td>
          <td data-menu="">{(link.booking || link.status === "active") && <RowMenu name={link.title} actions={[
            link.booking && { label: "Open booking", href: `/dashboard/bookings/${link.booking.id}` },
            link.status === "active" && { label: "Copy link", onSelect: () => copyLink(`${origin}/link/${link.token}`) },
            link.status === "active" && { label: "Open booking page", href: `/link/${link.token}` },
            link.status === "active" && { label: "Delete link", destructive: true, onSelect: () => setRemoving(link) },
          ]} />}</td>
        </tr>)}</tbody>
      </table>
      {!links.length && <EmptyState icon={<Link2 aria-hidden="true" />} title="No links yet" description="Send one guest a link that works once, for any free time or for times you choose." />}
    </div>
    <Pages page={at} pageSize={pageSize} total={links.length} onPage={setPage} />
    <Confirm open={!!removing} title="Delete this link?" description="Whoever has it can no longer book with it." action="Delete link" onClose={() => setRemoving(undefined)}
      onConfirm={async () => { await send(`/api/booking-links/${encodeURIComponent(removing!.id)}`, "DELETE"); notify("Link deleted."); router.refresh(); }} />
    {wanted && <LinkForm once={wanted === "once"} timezone={timezone} origin={origin} event={event} close={close} />}
  </>;
}

function LinkForm({ once, timezone, origin, event, close }: { once: boolean; timezone: string; origin: string; event: string; close: () => void }) {
  const router = useRouter();
  const [kind, setKind] = useState(once ? "event_type" : "one_off"), [start] = useState(() => ({ name: "", duration: "30", description: "", location: "", offers: firstOffers(timezone, 1) }));
  const [form, setForm] = useState(start), [ready, setReady] = useState("");
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    let body: object = { kind };
    if (kind === "one_off") {
      const { times, problem } = readOffers(form.offers, timezone);
      if (problem) throw new SendError(problem);
      body = { kind, name: form.name, durationMinutes: Number(form.duration), description: form.description, location: form.location, proposedStarts: times };
    }
    const { token } = await send<{ token: string }>("/api/booking-links", "POST", body, "The link could not be created. Try again.");
    setReady(`${origin}/link/${token}`); router.refresh();
  });
  if (ready) return <RecordDrawer open close={close} title="Your link is ready" footer={<Button type="button" variant="secondary" onClick={close}>Done</Button>}>
    <div data-form=""><p>Send it to your guest. It can be booked once.</p><p data-link-box="">{ready}</p><div><CopyButton value={ready} /></div></div>
  </RecordDrawer>;
  return <FormDrawer open close={close} title="New link" save={save} unsaved={kind === "one_off" && JSON.stringify(form) !== JSON.stringify(start)} action="Create link" pending="Creating…">
    <ChoiceCards legend="What the guest can choose" value={kind} onChange={next => { save.clear(); setKind(next); }} options={[
      { value: "one_off", label: "Times I choose", note: "For a meeting of its own", icon: CalendarClock },
      { value: "event_type", label: "Any free time", note: `One booking of ${event}`, icon: CalendarCheck },
    ]} />
    {kind === "one_off" && <>
      <Input id="meeting-name" label="Meeting name" required maxLength={80} value={form.name} onChange={({ target }) => set({ name: target.value })} />
      <OfferedTimes offers={form.offers} onChange={offers => set({ offers })} timezone={timezone} least={1} most={20} />
      <DurationField id="meeting-duration" value={form.duration} onChange={duration => set({ duration })} />
      <Input id="meeting-location" label="Where" optional maxLength={500} hint="A video link, a phone number or an address." value={form.location} onChange={({ target }) => set({ location: target.value })} />
      <TextArea id="meeting-description" label="Description" optional rows={3} maxLength={2000} value={form.description} onChange={({ target }) => set({ description: target.value })} />
    </>}
  </FormDrawer>;
}
