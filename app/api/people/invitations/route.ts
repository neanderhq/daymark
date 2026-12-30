import { requireAdmin } from "../../../../server/auth";
import { invite } from "../../../../server/invitations";

export async function POST(request: Request) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => null) as { emails?: unknown; role?: unknown } | null;
  const result = await invite(admin, body?.emails, body?.role);
  return Response.json(result, { status: "error" in result ? 400 : 201 });
}
