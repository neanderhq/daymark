import { WorkspaceHeader } from "@/app/components/workspace-header";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";

import { ContactsManager } from "../../components/forms/contacts-manager";
import { PageHeader } from "../../components/ui";
import { getAuth } from "../../../server/auth";
import { getDb } from "../../../server/db";
import { listContacts } from "../../../server/contacts";
import { user } from "../../../server/schema";

export const dynamic = "force-dynamic";

export default async function ContactsPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/login");

  const [profile] = await getDb()
    .select({ timezone: user.timezone })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  const hostTimezone = profile?.timezone ?? session.user.timezone;
  const contacts = await listContacts(session.user.id);

  return (
    <main className="app-shell">
      <WorkspaceHeader user={{ name: session.user.name, email: session.user.email }} />
      <div className="dashboard-content scheduling-content contacts-content">
        <PageHeader eyebrow="Your workspace" title="Contacts" description="Keep contact details and booking history together." />
        <ContactsManager
          timezone={hostTimezone}
          initialContacts={contacts.map((contact) => ({
            id: contact.id,
            name: contact.name,
            email: contact.email,
            timezone: contact.timezone,
            bookingCount: contact.bookingCount,
            lastBookingAt: contact.lastBookingAt?.toISOString() ?? null,
          }))}
        />
      </div>
    </main>
  );
}
