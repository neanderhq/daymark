import { setTimeout as delay } from "node:timers/promises";

import { maximumPasswordLength, minimumPasswordLength, passwordResetAvailable, requestPasswordReset, resetPassword } from "../../../../server/password-reset";
import { normalizeEmail } from "../../../../server/profile-validation";
import { publicJsonLimits, readPublicJsonBody } from "../../../../server/public-json-body";

const unavailable = "Password reset is not available right now. Try again later.";

async function readBody(request: Request) {
  if (request.headers.get("origin") !== new URL(process.env.DAYMARK_APP_URL!).origin) {
    return Response.json({ error: "Request origin rejected." }, { status: 403 });
  }
  return readPublicJsonBody(request, publicJsonLimits.vote);
}

/** Asks for a link. The answer is the same, and takes as long, whether or not the account exists. */
export async function POST(request: Request) {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const email = normalizeEmail(body?.email);
  if (email === null) return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  if (!passwordResetAvailable()) return Response.json({ error: unavailable }, { status: 503 });
  await Promise.all([
    requestPasswordReset(email).catch((error: { code?: string }) => {
      console.error("Password reset request failed", { code: error?.code });
    }),
    delay(1_000),
  ]);
  return Response.json({ ok: true });
}

export async function PUT(request: Request) {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const password = body?.password;
  if (typeof password !== "string" || password.length < minimumPasswordLength || password.length > maximumPasswordLength) {
    return Response.json({ error: `Use ${minimumPasswordLength} to ${maximumPasswordLength} characters.` }, { status: 400 });
  }
  try {
    const result = await resetPassword(body?.token, password);
    return result ? Response.json(result)
      : Response.json({ code: "INVALID_LINK", error: "This link has expired or was already used." }, { status: 410 });
  } catch (error) {
    console.error("Password reset failed", { code: (error as { code?: string }).code });
    return Response.json({ error: "Your password could not be changed. Try again shortly." }, { status: 503 });
  }
}
