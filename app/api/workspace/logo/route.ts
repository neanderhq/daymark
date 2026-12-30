import { eq } from "drizzle-orm";
import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { user } from "../../../../server/schema";
import { receivePicture, sendPicture, workspaceLogo } from "../../../../server/profile-photo";

const signIn = () => Response.json({ error: "Sign in required." }, { status: 401 });

export async function GET(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  try { return await sendPicture(workspaceLogo(session.user.id)); }
  catch { return Response.json({ error: "Logo unavailable." }, { status: 503 }); }
}

export async function POST(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  const picture = await receivePicture(request, "logo");
  if (picture instanceof Response) return picture;
  try {
    await workspaceLogo(session.user.id).save(picture.bytes, { resumable: false, contentType: picture.type, metadata: { cacheControl: "private, no-store" } });
    const url = "/api/workspace/logo?v=" + Date.now();
    await getDb().update(user).set({ workspaceLogo: url }).where(eq(user.id, session.user.id));
    return Response.json({ url, size: picture.bytes.length }, { status: 201 });
  } catch { return Response.json({ error: "The logo could not be saved. Try again shortly." }, { status: 503 }); }
}

export async function DELETE(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  try {
    await workspaceLogo(session.user.id).delete({ ignoreNotFound: true });
    await getDb().update(user).set({ workspaceLogo: null }).where(eq(user.id, session.user.id));
    return Response.json({ ok: true });
  } catch { return Response.json({ error: "The logo could not be removed. Try again shortly." }, { status: 503 }); }
}
