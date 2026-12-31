import { requireAdmin } from "../../../../../server/auth";
import { leaving, PeopleError } from "../../../../../server/handover";

/** What somebody would leave behind, and which meetings clash with the colleague's own. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  try { return Response.json(await leaving(admin.workspaceId, (await params).id, new URL(request.url).searchParams.get("to") ?? undefined)); }
  catch (error) {
    if (error instanceof PeopleError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
