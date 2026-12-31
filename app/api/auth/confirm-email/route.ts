import { getAuth } from "../../../../server/auth";
import { confirmEmail, sendConfirmation } from "../../../../server/confirm-email";
import { publicJsonLimits, readPublicJsonBody } from "../../../../server/public-json-body";

const foreign = (request: Request) => request.headers.get("origin") !== new URL(process.env.DAYMARK_APP_URL!).origin;
const rejected = () => Response.json({ error: "Request origin rejected." }, { status: 403 });

/** Sends the link to the signed-in person's own address. */
export async function POST(request: Request) {
  if (foreign(request)) return rejected();
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Sign in required." }, { status: 401 });
  if (!session.user.emailUnconfirmed) return Response.json({ ok: true });
  const result = await sendConfirmation(session.user);
  return result === "sent" ? Response.json({ ok: true })
    : Response.json({ error: result === "limited" ? "Enough links for today. Use the newest email, or try again tomorrow." : "The email could not be sent. Try again shortly." }, { status: result === "limited" ? 429 : 503 });
}

export async function PUT(request: Request) {
  if (foreign(request)) return rejected();
  const body = await readPublicJsonBody(request, publicJsonLimits.vote);
  if (body instanceof Response) return body;
  return Response.json({ ok: await confirmEmail(body?.token) });
}
