"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { CalendarCheck, SearchX } from "lucide-react";
import { Input as SearchField } from "../../components/ui/input";
import type { BookingView } from "../../server/booking-records";
import { formatSpan } from "../../server/timezone";
import { BookingDetail, BookingStatus, type BookingRecord, type BookingRules } from "./booking-detail";
import type { BookingMode } from "./booking-confirmation-actions";
import { InitialsAvatar } from "./initials-avatar";
import { SlideMark } from "./motion";
import { MultiSelect } from "./multi-select";
import { Pages } from "./pages";
import { RecordDrawer } from "./record-drawer";
import { RowMenu } from "./row-menu";
import { Button, Choice, EmptyState, type Option } from "./ui";

const views: { id: BookingView; label: string; none: string; hint: string }[] = [
  { id: "upcoming", label: "Upcoming", none: "No upcoming meetings", hint: "Share a link from Event types. Meetings show up here once a guest books." },
  { id: "past", label: "Past", none: "No past meetings", hint: "Meetings move here when they are over." },
  { id: "cancelled", label: "Cancelled", none: "No cancelled meetings", hint: "Meetings that you or a guest cancel show up here." },
];

export function BookingsList({ rows, extra, total, page, pageSize, view, search, meetings, options, timezone, rules, of = "", people = [] }: {
  rows: BookingRecord[]; /** The booking in the address when it is not one of the rows. */ extra: BookingRecord | null; total: number; page: number; pageSize: number;
  view: BookingView; search: string; meetings: string[]; options: Option[]; timezone: string; rules: BookingRules;
  /** Whose bookings these are. Empty for your own. */ of?: string; /** Colleagues who share theirs. */ people?: Option[];
}) {
  const router = useRouter(), params = useSearchParams();
  const [query, setQuery] = useState(search), [chosen, setChosen] = useState(meetings);
  const [waiting, startTransition] = useTransition();
  const [mode, setMode] = useState<BookingMode>("idle");
  const openId = params.get("booking");
  const open = openId ? rows.find(row => row.id === openId) ?? (extra?.id === openId ? extra : undefined) : undefined;
  // The drawer keeps what it shows while it slides away.
  const last = useRef(open);
  if (open) last.current = open;
  const shown = open ?? last.current;

  const address = (change: { view?: string; q?: string; meeting?: string[]; page?: number; booking?: string; of?: string }) => {
    const next = new URLSearchParams();
    const now = { view, q: query.trim(), meeting: chosen, page: 1, of, ...change };
    if (now.of) next.set("of", now.of);
    if (now.view !== "upcoming") next.set("view", now.view);
    if (now.q) next.set("q", now.q);
    if (now.meeting.length) next.set("meeting", now.meeting.join(","));
    if (now.page > 1) next.set("page", String(now.page));
    if (change.booking) next.set("booking", change.booking);
    return `/dashboard/bookings${next.size ? `?${next}` : ""}`;
  };
  const go = (href: string) => startTransition(() => router.replace(href, { scroll: false }));
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const timer = setTimeout(() => go(address({})), 250);
    return () => clearTimeout(timer);
    // Only typing waits. Everything else goes at once.
  }, [query]);

  const show = (id: string, next: BookingMode = "idle") => { setMode(next); window.history.pushState(null, "", address({ page, booking: id })); };
  const close = () => window.history.replaceState(null, "", address({ page }));
  const change = !rules.colleague || rules.colleague.manage;
  const filtered = !!search || meetings.length > 0, current = views.find(item => item.id === view)!;

  return <>
    <div data-list-tools="">
      <nav data-segments="" data-slide-track="" aria-label="Which meetings">
        <SlideMark className="" />
        {views.map(item => <Link key={item.id} href={address({ view: item.id })} scroll={false} aria-current={item.id === view ? "page" : undefined}>{item.label}</Link>)}
      </nav>
      {people.length > 0 && <Choice label="Whose bookings" value={of || "me"} options={[{ value: "me", label: "Your bookings" }, ...people]} className="md:w-44"
        onChange={next => { const whose = next === "me" ? "" : next; setQuery(""); setChosen([]); startTransition(() => router.push(address({ of: whose, q: "", meeting: [] }), { scroll: false })); }} />}
      {options.length > 1 && <MultiSelect label="Meeting" all="All meetings" many="meetings" options={options} value={chosen} onChange={value => { setChosen(value); go(address({ meeting: value })); }} className="md:w-44" />}
      <label data-list-search=""><span className="sr-only">Search bookings</span>
        <SearchField type="search" placeholder="Search guests and meetings" value={query} maxLength={100} onChange={event => setQuery(event.target.value)} /></label>
    </div>
    <div data-table-frame="" data-list="" role="region" aria-label="Bookings" aria-busy={waiting}>
      <table>
        <thead><tr>
          <th scope="col" data-list-count="">{total.toLocaleString("en")} {total === 1 ? "meeting" : "meetings"}</th>
          <th scope="col" data-wide="">Meeting</th><th scope="col" data-wide="">When</th><th scope="col">Status</th><th scope="col" data-menu=""><span className="sr-only">Actions</span></th>
        </tr></thead>
        <tbody>{rows.map(row => {
          const when = formatSpan(new Date(row.start), new Date(row.end), timezone);
          return <tr key={row.id}>
            <td><div data-person=""><InitialsAvatar id={row.guest.email} name={row.guest.name} size="small" /><div>
              <button type="button" data-row-open="" aria-label={`${row.guest.name}, ${row.title}, ${when}`} onClick={() => show(row.id)}>{row.guest.name}</button>
              <span data-wide="">{row.guest.email}</span><span data-narrow="">{row.title}</span><span data-narrow="">{when}</span>{row.clashes.length > 0 && <span data-narrow="">Clashes with another meeting</span>}
            </div></div></td>
            <td data-wide="">{row.title}</td>
            <td data-wide=""><time dateTime={row.start}>{when}</time>{row.clashes.length > 0 && <small data-clash="">Clashes with another meeting</small>}</td>
            <td><BookingStatus state={row.state} /></td>
            <td data-menu=""><RowMenu name={row.guest.name} actions={[
              { label: "Open", onSelect: () => show(row.id) },
              change && row.state === "upcoming" && row.source !== "one-off" && !!rules.username && { label: "Move to another time", onSelect: () => show(row.id, "move") },
              change && row.state === "upcoming" && { label: row.place ? "Change place" : "Add a place", onSelect: () => show(row.id, "place") },
              change && row.state === "upcoming" && { label: "Cancel meeting", destructive: true, onSelect: () => show(row.id, "cancel") },
            ]} /></td>
          </tr>;
        })}</tbody>
      </table>
      {!rows.length && (filtered
        ? <EmptyState icon={<SearchX aria-hidden="true" />} title="Nothing matches" description="Try another word, or clear the search and filters."><Button type="button" variant="secondary" onClick={() => { setQuery(""); setChosen([]); go(address({ q: "", meeting: [] })); }}>Clear search and filters</Button></EmptyState>
        : <EmptyState icon={<CalendarCheck aria-hidden="true" />} title={current.none} description={rules.colleague ? `Meetings of ${rules.colleague.name} show up here.` : current.hint} />)}
    </div>
    <Pages page={page} pageSize={pageSize} total={total} href={number => address({ page: number })} />
    <RecordDrawer open={!!open} close={close} title={shown?.title ?? "Meeting"} footer={shown && <Button type="button" variant="secondary" onClick={() => router.push(`/dashboard/bookings/${shown.id}`)}>Open as a page</Button>}>
      {shown && <BookingDetail key={shown.id} record={shown} timezone={timezone} rules={rules} mode={mode} />}
    </RecordDrawer>
  </>;
}
