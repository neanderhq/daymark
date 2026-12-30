import { Polls } from "../../components/forms/polls";
import { WorkspaceHeader } from "../../components/workspace-header";
import { requireHost } from "../../../server/host-page";
import { listPolls } from "../../../server/polls";

export const dynamic = "force-dynamic";
export const metadata = { title: "Polls" };

export default async function PollsPage() {
  const host = await requireHost();
  const polls = await listPolls(host.id);
  return <>
    <WorkspaceHeader user={host} />
    <Polls timezone={host.timezone} origin={new URL(process.env.DAYMARK_APP_URL!).origin} polls={polls.map(({ id, token, title, durationMinutes, status, optionCount, voteCount, createdAt }) => ({
      id, token, title, durationMinutes, status, times: optionCount, votes: voteCount, createdAt: createdAt.toISOString(),
    }))} />
  </>;
}
