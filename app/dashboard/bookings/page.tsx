import { and, asc, desc, eq, isNull } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";

import { PageHeading } from "../../components/app-shell";
import { BookingsList } from "../../components/bookings-list";
import { EmptyState } from "../../components/ui";
import { WorkspaceHeader } from "../../components/workspace-header";
import { countBookings, listBookings, type BookingView } from "../../../server/booking-records";
import { getDb } from "../../../server/db";
import { bookingEmailConfigured } from "../../../server/booking-email";
import { requireHost } from "../../../server/host-page";
import { eventType } from "../../../server/schema";
import { sharedWith } from "../../../server/sharing";
import { getAvailabilityRules } from "../../../server/slots";
import { zoneName } from "../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bookings" };

const pageSize = 20;

export default async function BookingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const host = await requireHost(), params = await searchParams;
  const text = (name: string) => { const value = params[name]; return (Array.isArray(value) ? value[0] : value) ?? ""; };
  // Somebody else's bookings open only while that person shares them.
  const people = await sharedWith(host.id), of = text("of") === host.id ? "" : text("of"), colleague = of ? people.find(({ id }) => id === of) : undefined;
  if (of && !colleague) return <>
    <WorkspaceHeader user={host} />
    <PageHeading title="Bookings" />
    <div data-panel=""><EmptyState title="These bookings aren’t shared with you" description="Ask your colleague to share them under Settings, then Sharing."><Link data-link="" href="/dashboard/bookings">See your bookings</Link></EmptyState></div>
  </>;
  const hostId = colleague?.id ?? host.id;
  const view: BookingView = text("view") === "past" || text("view") === "cancelled" ? text("view") as BookingView : "upcoming";
  const page = /^[1-9]\d{0,5}$/.test(text("page")) ? Number(text("page")) : 1;
  const events = await getDb().select({ value: eventType.id, label: eventType.name }).from(eventType).where(and(eq(eventType.userId, hostId), isNull(eventType.deletedAt))).orderBy(desc(eventType.isDefault), asc(eventType.name));
  const options = [...events, { value: "links", label: "Links with fixed times" }, { value: "polls", label: "Polls" }];
  const meetings = text("meeting").split(",").filter(value => options.some(option => option.value === value));
  const search = text("q").slice(0, 100), filter = { view, search, meetings };
  const [rows, total, rules] = await Promise.all([listBookings(hostId, filter, pageSize, (page - 1) * pageSize), countBookings(hostId, filter), getAvailabilityRules(hostId)]);
  if (!rows.length && page > 1) redirect(`/dashboard/bookings?${new URLSearchParams({ ...(of ? { of } : {}), view })}`);
  const wanted = text("booking"), extra = wanted && !rows.some(row => row.id === wanted) ? (await listBookings(hostId, { id: wanted }, 1))[0] ?? null : null;

  return <>
    <WorkspaceHeader user={host} />
    <PageHeading title="Bookings" description={`Meetings guests booked with ${colleague?.name ?? "you"}, in ${zoneName(host.timezone)}.`} />
    <BookingsList key={hostId} of={of} people={people.map(({ id, name }) => ({ value: id, label: name }))} rows={rows} extra={extra} total={total} page={page} pageSize={pageSize} view={view} search={search} meetings={meetings} options={options}
      timezone={host.timezone} rules={{ username: colleague ? colleague.username : host.username, horizonDays: rules.bookingHorizonDays, canSendEmail: bookingEmailConfigured(), ...(colleague ? { colleague: { name: colleague.name, manage: colleague.level === "manage" } } : {}) }} />
  </>;
}
