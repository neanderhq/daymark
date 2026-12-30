import Link from "next/link";

import { PageHeading } from "../../../components/app-shell";
import { HoursActions, SpecialDays, WeeklyHours } from "../../../components/forms/availability";
import { EmptyState } from "../../../components/ui";
import { usedBy } from "../../../components/used-by";
import { WorkspaceHeader } from "../../../components/workspace-header";
import { requireHost } from "../../../../server/host-page";
import { hoursSets } from "../../../../server/hours";
import { getDateInTimezone, zoneName } from "../../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Hours" };

export default async function HoursPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost(), { id } = await params, set = (await hoursSets(host.id)).find(own => own.id === id);
  if (!set) return <>
    <WorkspaceHeader user={host} record="Not found" />
    <PageHeading title="Hours not found" />
    <div data-panel="" data-record-page=""><EmptyState title="There are no such hours" description="They were deleted, or they belong to somebody else."><Link data-link="" href="/dashboard/availability">See your availability</Link></EmptyState></div>
  </>;
  const today = getDateInTimezone(new Date(), host.timezone);
  return <>
    <WorkspaceHeader user={host} record={set.name} />
    <PageHeading title={set.name} description={`${usedBy(set.used)}. Times are in ${zoneName(host.timezone)}.`}><HoursActions set={{ id, name: set.name, used: set.used }} /></PageHeading>
    <div data-stack="">
      <WeeklyHours set={id} saved={set.ranges} />
      <SpecialDays set={id} days={set.days.filter(day => day.date >= today)} timezone={host.timezone} />
      <p data-note="">Closed days and blocked times on your <Link data-link="" href="/dashboard/availability">Availability page</Link> count here too.</p>
    </div>
  </>;
}
