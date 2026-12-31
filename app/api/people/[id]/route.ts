import { requireAdmin } from "../../../../server/auth";
import { changeRole, deactivate, PeopleError, reactivate } from "../../../../server/handover";
import { isRole } from "../../../../server/invitations";

type Context = { params: Promise<{ id: string }> };

/** Another role, or back in after somebody was deactivated. */
export async function PATCH(request: Request, { params }: Context) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => null) as { role?: unknown; active?: unknown } | null, { id } = await params;
  try {
    if (body?.active === true) await reactivate(admin.workspaceId, id);
    else if (isRole(body?.role)) await changeRole(admin.workspaceId, id, body.role);
    else return Response.json({ error: "Choose Admin or Member." }, { status: 400 });
    return Response.json({ ok: true });
  } catch (error) { return refused(error); }
}

/** Ends the access and hands the work over. */
export async function DELETE(request: Request, { params }: Context) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => null) as { to?: unknown; meetings?: unknown } | null;
  if (typeof body?.to !== "string" || !body.to) return Response.json({ error: "Choose who takes over.", field: "to" }, { status: 400 });
  if (body.meetings !== "hand" && body.meetings !== "cancel") return Response.json({ error: "Choose what happens to the coming meetings." }, { status: 400 });
  try { return Response.json(await deactivate(admin, (await params).id, body.to, body.meetings)); } catch (error) { return refused(error); }
}

function refused(error: unknown) {
  if (error instanceof PeopleError) return Response.json({ error: error.message }, { status: error.status });
  throw error;
}
