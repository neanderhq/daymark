import { Contacts } from "../../components/forms/contacts";
import { WorkspaceHeader } from "../../components/workspace-header";
import { listContacts } from "../../../server/contacts";
import { requireHost } from "../../../server/host-page";

export const dynamic = "force-dynamic";
export const metadata = { title: "Contacts" };

export default async function ContactsPage() {
  const host = await requireHost(), contacts = await listContacts(host.id);
  return <>
    <WorkspaceHeader user={host} />
    <Contacts timezone={host.timezone} contacts={contacts.map(({ id, name, email, timezone, bookingCount, lastBookingAt }) => ({ id, name, email, timezone, bookings: bookingCount, last: lastBookingAt?.toISOString() ?? null }))} />
  </>;
}
