import { pollNotFoundMessage, submitPollVote } from "../../../../../../server/polls";
import { readJsonBody } from "../../../../../../server/scheduling";

type RouteContext = { params: Promise<{ token: string }> };

const pollTokenPattern = /^[A-Za-z0-9_-]{32}$/;

export async function POST(request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!pollTokenPattern.test(token)) return Response.json({ error: pollNotFoundMessage }, { status: 404 });

  const { status, error } = await submitPollVote(token, await readJsonBody(request));
  return Response.json(error ? { error } : { ok: true }, { status });
}
