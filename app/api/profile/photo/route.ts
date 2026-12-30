import { eq } from "drizzle-orm";
import { getAuth } from "../../../../server/auth";
import { getDb } from "../../../../server/db";
import { user } from "../../../../server/schema";
import { profilePhoto, receivePicture, sendPicture } from "../../../../server/profile-photo";
import { guestPhotoMark } from "../../../../server/public-pictures";

const signIn = () => Response.json({ error: "Sign in required." }, { status: 401 });

export async function GET(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  try { return await sendPicture(profilePhoto(session.user.id)); }
  catch { return Response.json({ error: "Photo unavailable." }, { status: 503 }); }
}

export async function POST(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  const picture = await receivePicture(request, "photo");
  if (picture instanceof Response) return picture;
  try {
    await profilePhoto(session.user.id).save(picture.bytes, { resumable: false, contentType: picture.type, metadata: { cacheControl: "private, no-store" } });
    const url = "/api/profile/photo?v=" + Date.now() + guestPhotoMark;
    await getDb().update(user).set({ image: url }).where(eq(user.id, session.user.id));
    return Response.json({ url, size: picture.bytes.length }, { status: 201 });
  } catch { return Response.json({ error: "The photo could not be saved. Try again shortly." }, { status: 503 }); }
}

export async function DELETE(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return signIn();
  try {
    await profilePhoto(session.user.id).delete({ ignoreNotFound: true });
    await getDb().update(user).set({ image: null }).where(eq(user.id, session.user.id));
    return Response.json({ ok: true });
  } catch { return Response.json({ error: "The photo could not be removed. Try again shortly." }, { status: 503 }); }
}
