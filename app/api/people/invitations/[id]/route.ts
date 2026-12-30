import { requireAdmin } from "../../../../../server/auth";
import { cancelInvitation, inviteAgain } from "../../../../../server/invitations";

type Context = { params: Promise<{ id: string }> };
const gone = () => Response.json({ error: "This invitation was used or cancelled already." }, { status: 404 });

/** Sends it again and gives it seven new days. */
export async function POST(request: Request, { params }: Context) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  const again = await inviteAgain(admin, (await params).id);
  return again ? Response.json(again) : gone();
}

export async function DELETE(request: Request, { params }: Context) {
  const admin = await requireAdmin(request);
  if (admin instanceof Response) return admin;
  return await cancelInvitation(admin, (await params).id) ? Response.json({ ok: true }) : gone();
}
