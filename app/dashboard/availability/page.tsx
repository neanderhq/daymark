import Link from "next/link";
import { and, asc, eq, gte } from "drizzle-orm";

import { PageHeading } from "../../components/app-shell";
import { BlockedTimes, BookingRules, HoursSets, SpecialDays, WeeklyHours, type Special } from "../../components/forms/availability";
import { WorkspaceHeader } from "../../components/workspace-header";
import { getDb } from "../../../server/db";
import { requireHost } from "../../../server/host-page";
import { ensureSchedulingDefaults } from "../../../server/scheduling";
import { hoursSets } from "../../../server/hours";
import { availabilityOverride, availabilityRange, blockedTime } from "../../../server/schema";
import { getAvailabilityRules } from "../../../server/slots";
import { getDateInTimezone, zoneName } from "../../../server/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Availability" };

export default async function AvailabilityPage() {
  const host = await requireHost();
  await ensureSchedulingDefaults(host.id);
  // Days that are over change nothing any more, so they are not listed.
  const today = getDateInTimezone(new Date(), host.timezone);
  const [ranges, rules, overrides, blocks, sets] = await Promise.all([
    getDb().select({ weekday: availabilityRange.weekday, startMinute: availabilityRange.startMinute, endMinute: availabilityRange.endMinute })
      .from(availabilityRange).where(eq(availabilityRange.userId, host.id)).orderBy(asc(availabilityRange.weekday), asc(availabilityRange.startMinute)),
    getAvailabilityRules(host.id),
    getDb().select({ date: availabilityOverride.date, startMinute: availabilityOverride.startMinute, endMinute: availabilityOverride.endMinute })
      .from(availabilityOverride).where(and(eq(availabilityOverride.userId, host.id), gte(availabilityOverride.date, today))).orderBy(asc(availabilityOverride.date), asc(availabilityOverride.startMinute)),
    getDb().select({ id: blockedTime.id, date: blockedTime.date, startMinute: blockedTime.startMinute, endMinute: blockedTime.endMinute, note: blockedTime.note })
      .from(blockedTime).where(and(eq(blockedTime.userId, host.id), gte(blockedTime.date, today))).orderBy(asc(blockedTime.date), asc(blockedTime.startMinute)),
    hoursSets(host.id),
  ]);
  const days = new Map<string, Special>();
  for (const { date, startMinute, endMinute } of overrides) {
    const day = days.get(date) ?? { date, ranges: [] };
    if (startMinute !== null && endMinute !== null) day.ranges.push({ startMinute, endMinute });
    days.set(date, day);
  }
  return <>
    <WorkspaceHeader user={host} />
    <PageHeading title="Availability" description={<>When guests can book you, in {zoneName(host.timezone)}. <Link data-link="" href="/settings/profile">Change time zone</Link></>} />
    <div data-stack="">
      <WeeklyHours saved={ranges} />
      <div data-panels=""><SpecialDays days={[...days.values()]} timezone={host.timezone} /><BlockedTimes blocks={blocks} timezone={host.timezone} /></div>
      <HoursSets sets={sets} />
      <BookingRules saved={rules} />
    </div>
  </>;
}
