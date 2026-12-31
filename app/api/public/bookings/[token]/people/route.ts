import { bringOthers, removeBrought } from "../../../../../../server/bookings";
import { BroughtError, readBrought } from "../../../../../../server/brought";
import { normalizeEmail } from "../../../../../../server/profile-validation";
import { readPublicJsonBody } from "../../../../../../server/public-json-body";
import { hasOnlyKeys } from "../../../../../../server/scheduling";
import { bookingActionErrorResponse } from "../../../../bookings/action-utils";

type Context = { params: Promise<{ token: string }> };
const confirmationTokenPattern = /^(?:[A-Za-z0-9_-]{32}|[a-f0-9]{48})$/;
const failed = (error: string, status: number) => Response.json({ error }, { status });

async function change(request: Request, context: Context, keys: string[], run: (token: string, body: Record<string, unknown>) => Promise<Response>) {
  const { token } = await context.params;
  if (!confirmationTokenPattern.test(token)) return failed("Booking not found.", 404);
  const body = await readPublicJsonBody(request, 4 * 1024);
  if (body instanceof Response) return body;
  if (!body || !hasOnlyKeys(body, keys)) return failed("Check the email addresses of the people you add.", 400);
  try {
    return await run(token, body);
  } catch (error) {
    return error instanceof BroughtError ? failed(error.message, error.status) : bookingActionErrorResponse(error);
  }
}

export const POST = (request: Request, context: Context) => change(request, context, ["people", "verificationCode", "resendCode"], async (confirmationToken, body) => {
  const emails = readBrought(body.people, "");
  if (!emails.length) return failed("Add at least one email address.", 400);
  return bringOthers({ confirmationToken, emails, verificationCode: body.verificationCode, resendCode: body.resendCode === true });
});

export const DELETE = (request: Request, context: Context) => change(request, context, ["email"], async (token, body) => {
  const email = normalizeEmail(body.email);
  if (!email) return failed("Check the email address.", 400);
  await removeBrought(token, email);
  return Response.json({ ok: true });
});
