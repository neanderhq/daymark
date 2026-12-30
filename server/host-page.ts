import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getAuth } from "./auth";
import { getDb } from "./db";
import { user } from "./schema";
import { isIanaTimezone } from "./timezone";
import { wantedPage, wantedPageHeader } from "./wanted-page";

/** The signed-in host of a page. Everybody else goes to the sign-in page. */
export async function requireHost() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) {
    const page = wantedPage((await headers()).get(wantedPageHeader));
    redirect(page && page !== "/dashboard" ? `/login?next=${encodeURIComponent(page)}` : "/login");
  }
  const [host] = await getDb().select({
    id: user.id, name: user.name, email: user.email, image: user.image, timezone: user.timezone, username: user.username, bookingEmails: user.bookingEmails,
    workspaceName: user.workspaceName, workspaceLogo: user.workspaceLogo,
  }).from(user).where(eq(user.id, session.user.id)).limit(1);
  if (!host) redirect("/login");
  const { workspaceName, workspaceLogo, ...person } = host;
  return { ...person, workspace: { name: workspaceName, logo: workspaceLogo }, image: host.image ?? undefined, timezone: isIanaTimezone(host.timezone) ? host.timezone : "UTC" };
}
