import { eq } from "drizzle-orm";
import { getAuth, requireAdmin } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { workspace } from "../../../../server/schema";
import { receivePicture, sendPicture, workspaceLogo } from "../../../../server/profile-photo";

const signIn = () => Response.json({ error: "Sign in required." }, { status: 401 });

export async function GET(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  try { return await sendPicture(workspaceLogo(session.user.workspaceId)); }
  catch { return Response.json({ error: "Logo unavailable." }, { status: 503 }); }
}

export async function POST(request: Request) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  const picture = await receivePicture(request, "logo");
  if (picture instanceof Response) return picture;
  try {
    await workspaceLogo(admin.workspaceId).save(picture.bytes, { resumable: false, contentType: picture.type, metadata: { cacheControl: "private, no-store" } });
    const url = "/api/workspace/logo?v=" + Date.now();
    await getDb().update(workspace).set({ logo: url }).where(eq(workspace.id, admin.workspaceId));
    return Response.json({ url, size: picture.bytes.length }, { status: 201 });
  } catch { return Response.json({ error: "The logo could not be saved. Try again shortly." }, { status: 503 }); }
}

export async function DELETE(request: Request) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  try {
    await workspaceLogo(admin.workspaceId).delete({ ignoreNotFound: true });
    await getDb().update(workspace).set({ logo: null }).where(eq(workspace.id, admin.workspaceId));
    return Response.json({ ok: true });
  } catch { return Response.json({ error: "The logo could not be removed. Try again shortly." }, { status: 503 }); }
}
