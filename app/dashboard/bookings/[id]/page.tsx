import Link from "next/link";

import { PageHeading } from "../../../components/app-shell";
import { BookingDetail } from "../../../components/booking-detail";
import { EmptyState } from "../../../components/ui";
import { WorkspaceHeader } from "../../../components/workspace-header";
import { listBookings } from "../../../../server/booking-records";
import { bookingEmailConfigured } from "../../../../server/booking-email";
import { requireHost } from "../../../../server/host-page";
import { bookingAccess, sharedWith } from "../../../../server/sharing";
import { getAvailabilityRules } from "../../../../server/slots";

export const dynamic = "force-dynamic";
export const metadata = { title: "Booking details" };

export default async function BookingPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost(), { id } = await params;
  const access = await bookingAccess(host.id, id), hostId = access?.hostId ?? host.id;
  const [[record], rules, people] = await Promise.all([access ? listBookings(hostId, { id }, 1) : [], getAvailabilityRules(hostId), hostId === host.id ? [] : sharedWith(host.id)]);
  const colleague = people.find(person => person.id === hostId);
  return <>
    <WorkspaceHeader user={host} parent={colleague && `/dashboard/bookings?of=${encodeURIComponent(colleague.id)}`} record={record?.guest.name ?? "Not found"} />
    <PageHeading title={record?.title ?? "Booking not found"} description={colleague && `A meeting of ${colleague.name}`} />
    <div data-panel="" data-record-page="">
      {record ? <BookingDetail record={record} timezone={host.timezone} rules={{ username: colleague ? colleague.username : host.username, horizonDays: rules.bookingHorizonDays, canSendEmail: bookingEmailConfigured(), ...(access && access.level !== "own" ? { colleague: { name: colleague?.name ?? "The host", manage: access.level === "manage" } } : {}) }} />
        : <EmptyState title="There is no such booking" description="It doesn’t exist, or it belongs to somebody else."><Link data-link="" href="/dashboard/bookings">See all bookings</Link></EmptyState>}
    </div>
  </>;
}
