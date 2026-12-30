import { notFound } from "next/navigation";

import { ContactDetail } from "../../../components/forms/contacts";
import { WorkspaceHeader } from "../../../components/workspace-header";
import { countBookings, listBookings } from "../../../../server/booking-records";
import { getContact } from "../../../../server/contacts";
import { requireHost } from "../../../../server/host-page";

export const dynamic = "force-dynamic";
export const metadata = { title: "Contact details" };

export default async function ContactPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost(), { id } = await params;
  const contact = await getContact(host.id, id);
  if (!contact) notFound();
  const [meetings, total] = await Promise.all([listBookings(host.id, { guest: contact.email }, 50), countBookings(host.id, { guest: contact.email })]);
  return <>
    <WorkspaceHeader user={host} record={contact.name} />
    <ContactDetail contact={{ id, name: contact.name, email: contact.email, timezone: contact.timezone }} meetings={meetings} total={total} timezone={host.timezone} />
  </>;
}
