import { pollNotFoundMessage, requestPollVoteCode } from "../../../../../../../server/polls";
import { readJsonBody } from "../../../../../../../server/scheduling";

type RouteContext = { params: Promise<{ token: string }> };

export async function POST(request: Request, context: RouteContext) {
  const { token } = await context.params;
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return Response.json({ error: pollNotFoundMessage }, { status: 404 });
  const appUrl = process.env.DAYMARK_APP_URL;
  if (appUrl && request.headers.get("origin") !== new URL(appUrl).origin) {
    return Response.json({ error: "Request origin rejected." }, { status: 403 });
  }

  const { status, error } = await requestPollVoteCode(
    token, await readJsonBody(request), request.headers.get("x-forwarded-for"),
  );
  return Response.json(error ? { error } : { ok: true }, { status });
}
