import { eq } from "drizzle-orm";
import { getDb } from "../../../../../../server/db";
import { normalizeSlug } from "../../../../../../server/profile-validation";
import { profilePhoto, sendPicture, workspaceLogo } from "../../../../../../server/profile-photo";
import { publicPictures } from "../../../../../../server/public-pictures";
import { user, workspace } from "../../../../../../server/schema";

/** The photo and the logo that guests see on a host's booking pages. */
export async function GET(_request: Request, context: { params: Promise<{ username: string; picture: string }> }) {
  const params = await context.params, username = normalizeSlug(params.username);
  if (username === null || (params.picture !== "photo" && params.picture !== "logo")) return new Response(null, { status: 404 });
  const [host] = await getDb().select({ id: user.id, username: user.username, image: user.image, workspaceLogo: workspace.logo, workspaceId: user.workspaceId })
    .from(user).leftJoin(workspace, eq(workspace.id, user.workspaceId)).where(eq(user.username, username)).limit(1);
  if (!host || !publicPictures(host)[params.picture]) return new Response(null, { status: 404 });
  // Five minutes: a removed picture soon stops showing.
  try { return await sendPicture(params.picture === "photo" ? profilePhoto(host.id) : workspaceLogo(host.workspaceId!), "public, max-age=300"); }
  catch { return new Response(null, { status: 503 }); }
}
