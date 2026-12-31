import Link from "next/link";

import { PageHeading } from "../../../components/app-shell";
import { BookingDetail } from "../../../components/booking-detail";
import { EmptyState } from "../../../components/ui";
import { WorkspaceHeader } from "../../../components/workspace-header";
import { listBookings } from "../../../../server/booking-records";
import { bookingEmailConfigured } from "../../../../server/booking-email";
import { requireHost } from "../../../../server/host-page";
import { getAvailabilityRules } from "../../../../server/slots";

export const dynamic = "force-dynamic";
export const metadata = { title: "Booking details" };

export default async function BookingPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost(), { id } = await params;
  const [[record], rules] = await Promise.all([listBookings(host.id, { id }, 1), getAvailabilityRules(host.id)]);
  return <>
    <WorkspaceHeader user={host} record={record?.guest.name ?? "Not found"} />
    <PageHeading title={record?.title ?? "Booking not found"} />
    <div data-panel="" data-record-page="">
      {record ? <BookingDetail record={record} timezone={host.timezone} rules={{ username: host.username, horizonDays: rules.bookingHorizonDays, canSendEmail: bookingEmailConfigured() }} />
        : <EmptyState title="There is no such booking" description="It doesn’t exist, or it belongs to somebody else."><Link data-link="" href="/dashboard/bookings">See all bookings</Link></EmptyState>}
    </div>
  </>;
}
