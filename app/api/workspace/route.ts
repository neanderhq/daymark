import { eq } from "drizzle-orm";
import { requireAdmin } from "../../../server/auth";
import { getDb } from "../../../server/db";
import { normalizeWorkspaceName } from "../../../server/profile-validation";
import { workspace } from "../../../server/schema";

export async function PATCH(request: Request) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  const body = await request.json().catch(() => null) as { name?: unknown } | null;
  const name = normalizeWorkspaceName(body?.name);
  if (!name) return Response.json({ error: "Enter a name of up to 80 characters." }, { status: 400 });
  await getDb().update(workspace).set({ name }).where(eq(workspace.id, admin.workspaceId));
  return Response.json({ name });
}
