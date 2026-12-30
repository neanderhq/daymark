import { bookingEmailConfigured } from "../../../../../server/booking-email";
import { getPublicPoll, pollNotFoundMessage } from "../../../../../server/polls";

type RouteContext = { params: Promise<{ token: string }> };

const pollTokenPattern = /^[A-Za-z0-9_-]{32}$/;

export async function GET(_request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!pollTokenPattern.test(token)) return Response.json({ error: pollNotFoundMessage }, { status: 404 });

  const publicPoll = await getPublicPoll(token);
  if (!publicPoll) return Response.json({ error: pollNotFoundMessage }, { status: 404 });
  return Response.json({
    title: publicPoll.title,
    description: publicPoll.description,
    // The booked meeting can have another place. Its emails say which.
    location: publicPoll.booking ? null : publicPoll.location,
    durationMinutes: publicPoll.durationMinutes,
    showVotes: publicPoll.showVotes,
    status: publicPoll.status,
    canSendCode: bookingEmailConfigured(),
    options: publicPoll.options.map((option: { id: string; startUtc: Date }) => ({
      id: option.id,
      startUtc: option.startUtc.toISOString(),
    })),
    votes: publicPoll.votes.map((vote: { name: string; optionIds: string[] }) => ({
      name: vote.name,
      optionIds: vote.optionIds,
    })),
    votesTruncated: publicPoll.votesTruncated,
    booking: publicPoll.booking
      ? {
          startUtc: publicPoll.booking.startUtc.toISOString(),
          status: publicPoll.booking.status,
        }
      : null,
  });
}
