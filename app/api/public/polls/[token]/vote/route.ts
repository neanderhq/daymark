import { pollNotFoundMessage, submitPollVote } from "../../../../../../server/polls";
import { publicJsonLimits, readPublicJsonBody } from "../../../../../../server/public-json-body";

type RouteContext = { params: Promise<{ token: string }> };

const pollTokenPattern = /^[A-Za-z0-9_-]{32}$/;

export async function POST(request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!pollTokenPattern.test(token)) return Response.json({ error: pollNotFoundMessage }, { status: 404 });

  const body = await readPublicJsonBody(request, publicJsonLimits.vote);
  if (body instanceof Response) return body;
  const { status, error } = await submitPollVote(token, body);
  return Response.json(error ? { error } : { ok: true }, { status });
}
