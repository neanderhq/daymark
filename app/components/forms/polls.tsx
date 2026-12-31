"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { ChartColumn, Plus } from "lucide-react";
import { Switch } from "../../../components/ui/switch";
import { formatInstant } from "../../../server/timezone";
import { PageHeading } from "../app-shell";
import { Confirm } from "../confirm-action";
import { CopyButton, copyLink } from "../copy-button";
import { DurationField } from "../duration-field";
import { FormDrawer, useSave } from "../form-drawer";
import { notify } from "../notices";
import { OfferedTimes, firstOffers, readOffers } from "../offered-times";
import { Pages } from "../pages";
import { RowMenu } from "../row-menu";
import { send, SendError } from "../send";
import { Button, EmptyState, Input, Status, TextArea } from "../ui";

export type PollRow = { id: string; token: string; title: string; durationMinutes: number; status: "open" | "closed"; times: number; votes: number; createdAt: string };
const pageSize = 20;
export const PollStatus = ({ status, booked }: { status: PollRow["status"]; booked?: boolean }) => status === "open" ? <Status tone="info">Open for votes</Status> : <Status tone={booked === false ? "neutral" : "success"}>{booked === false ? "Closed" : "Booked"}</Status>;

export function DeletePoll({ poll, onClose, after }: { poll?: { id: string; title: string }; onClose: () => void; after: () => void }) {
  return <Confirm open={!!poll} title="Delete this poll?" description={`“${poll?.title}” and all its votes are deleted, and its link stops working. This cannot be undone.`} action="Delete poll" onClose={onClose}
    onConfirm={async () => { await send(`/api/polls/${poll!.id}`, "DELETE"); notify("Poll deleted."); after(); }} />;
}

export function Polls({ polls, timezone, origin }: { polls: PollRow[]; timezone: string; origin: string }) {
  const router = useRouter(), creating = useSearchParams().has("new");
  const [removing, setRemoving] = useState<PollRow>(), [page, setPage] = useState(1);
  const at = Math.min(page, Math.max(1, Math.ceil(polls.length / pageSize)));
  return <>
    <PageHeading title="Polls" description="Let a group vote on a time, then book the winner.">
      <Button type="button" onClick={() => window.history.pushState(null, "", "/dashboard/polls?new")}><Plus aria-hidden />New poll</Button>
    </PageHeading>
    <div data-table-frame="" data-list="" role="region" aria-label="Polls">
      <table>
        <thead><tr>
          <th scope="col" data-list-count="">{polls.length.toLocaleString("en")} {polls.length === 1 ? "poll" : "polls"}</th>
          <th scope="col" data-wide="">Voters</th><th scope="col" data-wide="">Created</th><th scope="col">Status</th><th scope="col" data-link-column=""><span className="sr-only">Link</span></th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>{polls.slice((at - 1) * pageSize, at * pageSize).map(poll => <tr key={poll.id}>
          <td><Link data-row-open="" href={`/dashboard/polls/${poll.id}`}>{poll.title}</Link><span>{poll.times} times · {poll.durationMinutes} minutes</span></td>
          <td data-wide="">{poll.votes || "None yet"}</td>
          <td data-wide="">{formatInstant(new Date(poll.createdAt), timezone)}</td>
          <td><PollStatus status={poll.status} /></td>
          <td data-link-column="">{poll.status === "open" && <CopyButton icon name={poll.title} value={`${origin}/polls/${poll.token}`} />}</td>
          <td data-menu=""><RowMenu name={poll.title} actions={[
            { label: poll.status === "open" ? "See votes and book" : "Open", href: `/dashboard/polls/${poll.id}` },
            poll.status === "open" && { label: "Copy link", onSelect: () => copyLink(`${origin}/polls/${poll.token}`) },
            { label: "Open voting page", href: `/polls/${poll.token}` },
            poll.status === "open" && { label: "Delete poll", destructive: true, onSelect: () => setRemoving(poll) },
          ]} /></td>
        </tr>)}</tbody>
      </table>
      {!polls.length && <EmptyState icon={<ChartColumn aria-hidden="true" />} title="No polls yet" description="Offer a few times and send one link to everybody. You see who can come when." />}
    </div>
    <Pages page={at} pageSize={pageSize} total={polls.length} onPage={setPage} />
    <DeletePoll poll={removing} onClose={() => setRemoving(undefined)} after={() => router.refresh()} />
    {creating && <PollForm timezone={timezone} close={() => window.history.replaceState(null, "", "/dashboard/polls")} />}
  </>;
}

function PollForm({ timezone, close }: { timezone: string; close: () => void }) {
  const router = useRouter();
  const [start] = useState(() => ({ title: "", description: "", location: "", duration: "30", showVotes: false, offers: firstOffers(timezone, 2) }));
  const [form, setForm] = useState(start), [done, setDone] = useState(false);
  const set = (change: Partial<typeof start>) => { save.clear(); setForm(now => ({ ...now, ...change })); };
  const save = useSave(async () => {
    const { times, problem } = readOffers(form.offers, timezone);
    if (problem) throw new SendError(problem);
    const { id } = await send<{ id: string }>("/api/polls", "POST", { title: form.title, description: form.description, location: form.location, durationMinutes: Number(form.duration), showVotes: form.showVotes, options: times }, "The poll could not be created. Try again.");
    setDone(true); notify("Poll created. Send its link to your group."); router.push(`/dashboard/polls/${id}`); router.refresh();
  });
  return <FormDrawer open close={close} title="New poll" save={save} unsaved={!done && JSON.stringify(form) !== JSON.stringify(start)} action="Create poll" pending="Creating…">
    <Input id="poll-title" label="What is the meeting about?" required maxLength={80} value={form.title} onChange={({ target }) => set({ title: target.value })} />
    <OfferedTimes offers={form.offers} onChange={offers => set({ offers })} timezone={timezone} least={2} most={40} />
    <DurationField id="poll-duration" value={form.duration} onChange={duration => set({ duration })} />
    <Input id="poll-location" label="Where" optional maxLength={500} hint="A video link, a phone number or an address. You can also add it when you book." value={form.location} onChange={({ target }) => set({ location: target.value })} />
    <TextArea id="poll-description" label="Description" optional rows={3} maxLength={500} value={form.description} onChange={({ target }) => set({ description: target.value })} />
    <label data-switch="" htmlFor="poll-show"><span>Show votes to the group<small>Everybody with the link sees who picked which time.</small></span><Switch id="poll-show" checked={form.showVotes} onCheckedChange={showVotes => set({ showVotes })} /></label>
  </FormDrawer>;
}
