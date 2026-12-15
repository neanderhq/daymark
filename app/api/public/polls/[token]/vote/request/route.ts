import { pollNotFoundMessage } from "../../../../../../../server/polls";
import { requestPollVoteCode } from "../../../../../../../server/poll-vote-proof";
import { publicJsonLimits, readPublicJsonBody } from "../../../../../../../server/public-json-body";

type RouteContext = { params: Promise<{ token: string }> };
const pollTokenPattern = /^[A-Za-z0-9_-]{32}$/;

export async function POST(request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!pollTokenPattern.test(token)) return Response.json({ error: pollNotFoundMessage }, { status: 404 });

  const origin = URL.parse(process.env.DAYMARK_APP_URL ?? "")?.origin;
  if (origin && request.headers.get("origin") !== origin) {
    return Response.json({ error: "Request origin rejected." }, { status: 403 });
  }

  const body = await readPublicJsonBody(request, publicJsonLimits.voteCodeRequest);
  if (body instanceof Response) return body;
  const { status, error } = await requestPollVoteCode(token, body);
  return Response.json(error ? { error } : { ok: true }, { status });
}
