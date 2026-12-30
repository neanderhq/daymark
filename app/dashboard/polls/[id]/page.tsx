import { WorkspaceHeader } from "@/app/components/workspace-header";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";

import { PollDetail } from "../../../components/forms/poll-detail";
import { PageHeader } from "../../../components/ui";
import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { getHostPoll, getPollResults } from "../../../../server/polls";
import { user } from "../../../../server/schema";

export const dynamic = "force-dynamic";

export default async function PollDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/login");
  const { id } = await params;

  const hostPoll = await getHostPoll(session.user.id, id);
  const pollResults = await getPollResults(session.user.id, id);
  if (!hostPoll || !pollResults) redirect("/dashboard/polls");

  const [profile] = await getDb()
    .select({ timezone: user.timezone })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  const hostTimezone = profile?.timezone ?? session.user.timezone;

  return (
    <div className="app-shell">
      <WorkspaceHeader user={{ id: session.user.id, image: session.user.image ?? undefined, name: session.user.name, email: session.user.email }} record={hostPoll.title} />
      <div className="dashboard-content scheduling-content">
        <PageHeader eyebrow="Your workspace" title={hostPoll.title} description="Review votes, share the poll, and book the winning time." />
        <PollDetail
          timezone={hostTimezone}
          poll={{
            ...hostPoll,
            createdAt: hostPoll.createdAt.toISOString(),
            updatedAt: hostPoll.updatedAt.toISOString(),
            options: hostPoll.options.map((option) => ({
              ...option,
              startUtc: option.startUtc.toISOString(),
            })),
            booking: hostPoll.booking
              ? {
                  ...hostPoll.booking,
                  startUtc: hostPoll.booking.startUtc.toISOString(),
                  endUtc: hostPoll.booking.endUtc.toISOString(),
                }
              : null,
          }}
          votesTruncated={pollResults.votesTruncated}
          results={pollResults.results.map((result) => ({
            ...result,
            startUtc: result.startUtc.toISOString(),
          }))}
        />
      </div>
    </div>
  );
}

export const metadata = { title: "Poll details" };
