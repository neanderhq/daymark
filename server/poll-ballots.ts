import { asc, eq, sql } from "drizzle-orm";

import { getDb } from "./db";
import { pollVote } from "./schema";

export const maxPollBallots = 100;

export async function getPollBallots(pollId: string, executor: Pick<ReturnType<typeof getDb>, "select"> = getDb()) {
  // Use the existing (poll_id, email) index to bound the scan even for legacy
  // polls. Restore the original chronological order within the retained set.
  const ballotWindow = executor
    .select({
      id: pollVote.id,
      name: pollVote.name,
      email: pollVote.email,
      timezone: pollVote.timezone,
      createdAt: pollVote.createdAt,
    })
    .from(pollVote)
    .where(eq(pollVote.pollId, pollId))
    .orderBy(asc(pollVote.email))
    .limit(maxPollBallots + 1)
    .as("ballot_window");

  const rows = await executor
    .select({
      id: ballotWindow.id,
      name: ballotWindow.name,
      email: ballotWindow.email,
      timezone: ballotWindow.timezone,
      position: sql<number>`row_number() over (order by ${ballotWindow.email})`.mapWith(Number),
    })
    .from(ballotWindow)
    .orderBy(asc(ballotWindow.createdAt), asc(ballotWindow.id));
  return {
    ballots: rows.filter((row) => row.position <= maxPollBallots),
    votesTruncated: rows.length > maxPollBallots,
  };
}
