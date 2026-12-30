import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { redirect } from "next/navigation";

import { PageHeading } from "../../components/app-shell";
import { BookingsList } from "../../components/bookings-list";
import { WorkspaceHeader } from "../../components/workspace-header";
import { countBookings, listBookings, type BookingView } from "../../../server/booking-records";
import { getDb } from "../../../server/db";
import { bookingEmailConfigured } from "../../../server/booking-email";
import { requireHost } from "../../../server/host-page";
import { eventType } from "../../../server/schema";
import { getAvailabilityRules } from "../../../server/slots";
import { zoneName } from "../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Bookings" };

const pageSize = 20;

export default async function BookingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const host = await requireHost(), params = await searchParams;
  const text = (name: string) => { const value = params[name]; return (Array.isArray(value) ? value[0] : value) ?? ""; };
  const view: BookingView = text("view") === "past" || text("view") === "cancelled" ? text("view") as BookingView : "upcoming";
  const page = /^[1-9]\d{0,5}$/.test(text("page")) ? Number(text("page")) : 1;
  const events = await getDb().select({ value: eventType.id, label: eventType.name }).from(eventType).where(and(eq(eventType.userId, host.id), isNull(eventType.deletedAt))).orderBy(desc(eventType.isDefault), asc(eventType.name));
  const options = [...events, { value: "links", label: "Links with fixed times" }, { value: "polls", label: "Polls" }];
  const meetings = text("meeting").split(",").filter(value => options.some(option => option.value === value));
  const search = text("q").slice(0, 100), filter = { view, search, meetings };
  const [rows, total, rules] = await Promise.all([listBookings(host.id, filter, pageSize, (page - 1) * pageSize), countBookings(host.id, filter), getAvailabilityRules(host.id)]);
  if (!rows.length && page > 1) redirect(`/dashboard/bookings${view === "upcoming" ? "" : `?view=${view}`}`);
  const wanted = text("booking"), extra = wanted && !rows.some(row => row.id === wanted) ? (await listBookings(host.id, { id: wanted }, 1))[0] ?? null : null;

  return <>
    <WorkspaceHeader user={host} />
    <PageHeading title="Bookings" description={`Meetings guests booked with you, in ${zoneName(host.timezone)}.`} />
    <BookingsList rows={rows} extra={extra} total={total} page={page} pageSize={pageSize} view={view} search={search} meetings={meetings} options={options}
      timezone={host.timezone} rules={{ username: host.username, horizonDays: rules.bookingHorizonDays, canSendEmail: bookingEmailConfigured() }} />
  </>;
}
