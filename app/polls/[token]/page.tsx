import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";

import { PublicPoll } from "../../components/public-poll";
import { getDb } from "../../../server/db";
import { publicPictures } from "../../../server/public-pictures";
import { poll, user } from "../../../server/schema";

export default async function PublicPollPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) notFound();
  // Only for the logo while the poll opens, so the poll never waits for a problem here.
  const [host] = await getDb().select({ username: user.username, image: user.image, workspaceLogo: user.workspaceLogo })
    .from(poll).innerJoin(user, eq(poll.hostId, user.id)).where(eq(poll.token, token)).limit(1).catch(() => []);

  return <PublicPoll token={token} logo={host && publicPictures(host).logo} />;
}

export const metadata = { title: "Vote on a time" };
