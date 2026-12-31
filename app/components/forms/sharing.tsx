"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CalendarCog, Eye, Plus, UserRound } from "lucide-react";
import { PanelHeading } from "../app-shell";
import { ChoiceCards } from "../choice-cards";
import { Confirm } from "../confirm-action";
import { FormWindow, useSave } from "../form-drawer";
import { InitialsAvatar } from "../initials-avatar";
import { notify } from "../notices";
import { RowMenu } from "../row-menu";
import { send, words } from "../send";
import { Button, Choice, EmptyState, Field, SearchSelect } from "../ui";

type Level = "read" | "manage";
type Colleague = { id: string; name: string; email: string };
type Share = Colleague & { level: Level };

const levels: Record<Level, string> = { read: "Can see", manage: "Can manage" };
const cards = [
  { value: "read", label: "Can see", note: "Opens your meetings, changes nothing", icon: Eye },
  { value: "manage", label: "Can manage", note: "Also moves and cancels them", icon: CalendarCog },
];

function ShareWindow({ options, close }: { options: Colleague[]; close: () => void }) {
  const router = useRouter(), [to, setTo] = useState(options.length === 1 ? options[0].id : ""), [level, setLevel] = useState<string>("read");
  const save = useSave(async () => {
    await send("/api/sharing", "PUT", { to, level }, "Your bookings could not be shared. Try again.");
    close(); notify(`${options.find(({ id }) => id === to)?.name} can open your bookings now.`); router.refresh();
  });
  const list = options.map(({ id, name, email }) => ({ value: id, label: `${name}, ${email}` })), choose = (value: string) => { save.clear(); setTo(value); };
  return <FormWindow open close={close} title="Share your bookings" save={save} unsaved={false} action="Share" shown={["to"]}
    description="All of them, with names, email addresses and answers of your guests. Your contacts stay private.">
    <Field id="share-to" label="Colleague" error={save.errorFor("to")}>
      {list.length > 8 ? <SearchSelect id="share-to" label="Colleague" value={to} options={list} onChange={choose} /> : <Choice id="share-to" value={to} options={list} placeholder="Choose somebody" onChange={choose} />}
    </Field>
    <div data-field=""><span>What they can do</span><ChoiceCards legend="What they can do" options={cards} value={level} onChange={setLevel} /></div>
  </FormWindow>;
}

const Who = ({ id, name, email }: Colleague) => <><InitialsAvatar id={id} name={name} size="small" /><div data-grow=""><strong>{name}</strong><span>{email}</span></div></>;

export function Sharing({ admin, colleagues, mine, theirs }: { admin: boolean; colleagues: Colleague[]; mine: Share[]; theirs: Share[] }) {
  const router = useRouter(), [adding, setAdding] = useState(false), [stopping, setStopping] = useState<Share>();
  const left = colleagues.filter(({ id }) => !mine.some(share => share.id === id));
  const change = (share: Share, level: Level) => void send("/api/sharing", "PUT", { to: share.id, level }).then(() => {
    notify(level === "manage" ? `${share.name} can move and cancel your meetings now.` : `${share.name} can only see your meetings now.`); router.refresh();
  }, error => notify(words(error), "info"));
  return <>
    <section data-panel="" aria-labelledby="mine-title">
      <PanelHeading id="mine-title" title="Who can open your bookings" description="For example an assistant, or somebody who stands in for you.">
        {left.length > 0 && <Button type="button" onClick={() => setAdding(true)}><Plus aria-hidden />Share bookings</Button>}
      </PanelHeading>
      {mine.length ? <ul data-panel-list="">{mine.map(share => <li key={share.id}>
        <Who {...share} /><span>{levels[share.level]}</span>
        <RowMenu name={share.name} actions={[
          share.level === "read" ? { label: "Let them manage", onSelect: () => change(share, "manage") } : { label: "Let them only see", onSelect: () => change(share, "read") },
          { label: "Stop sharing", destructive: true, onSelect: () => setStopping(share) },
        ]} />
      </li>)}</ul>
        : colleagues.length ? <EmptyState icon={<UserRound aria-hidden="true" />} title="Only you" description="Nobody else can open your bookings." />
          : <EmptyState icon={<UserRound aria-hidden="true" />} title="You are the only person here" description={admin ? "Invite a colleague first." : "Once a colleague joins, you can share your bookings."}>{admin && <Link data-link="" href="/settings/people">Open People</Link>}</EmptyState>}
    </section>
    {theirs.length > 0 && <section data-panel="" data-below="" aria-labelledby="theirs-title">
      <PanelHeading id="theirs-title" title="Shared with you" />
      <ul data-panel-list="">{theirs.map(share => <li key={share.id}>
        <Who {...share} /><span>{share.level === "manage" ? "You can manage" : "You can see"}</span><Link data-link="" href={`/dashboard/bookings?of=${encodeURIComponent(share.id)}`} aria-label={`Open the bookings of ${share.name}`}>Open</Link>
      </li>)}</ul>
    </section>}
    {adding && <ShareWindow options={left} close={() => setAdding(false)} />}
    <Confirm open={!!stopping} title={`Stop sharing with ${stopping?.name ?? ""}?`} description="They can’t open your bookings any more, from now on. You can share them again later." action="Stop sharing" onClose={() => setStopping(undefined)}
      onConfirm={async () => { await send("/api/sharing", "DELETE", { to: stopping!.id }); notify(`${stopping!.name} can’t open your bookings any more.`); router.refresh(); }} />
  </>;
}
