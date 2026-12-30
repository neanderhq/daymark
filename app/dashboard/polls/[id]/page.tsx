import { redirect } from "next/navigation";

import { PollDetail } from "../../../components/forms/poll-detail";
import { WorkspaceHeader } from "../../../components/workspace-header";
import { requireHost } from "../../../../server/host-page";
import { getHostPoll, getPollResults } from "../../../../server/polls";

export const dynamic = "force-dynamic";
export const metadata = { title: "Poll details" };

export default async function PollDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost(), { id } = await params;
  const [poll, answers] = await Promise.all([getHostPoll(host.id, id), getPollResults(host.id, id)]);
  if (!poll || !answers) redirect("/dashboard/polls");
  const { title, description, location, durationMinutes, token, showVotes, status, createdAt, booking } = poll;
  return <>
    <WorkspaceHeader user={host} record={title} />
    <PollDetail timezone={host.timezone} origin={new URL(process.env.DAYMARK_APP_URL!).origin} votesTruncated={answers.votesTruncated}
      poll={{ id, title, description, location, durationMinutes, token, showVotes, status, createdAt: createdAt.toISOString(), booking: booking && { id: booking.id, startUtc: booking.startUtc.toISOString(), status: booking.status } }}
      results={answers.results.map(result => ({ ...result, startUtc: result.startUtc.toISOString() }))} />
  </>;
}
