import { notFound, redirect } from "next/navigation";

import { SettingsFrame } from "../../components/settings-frame";
import { AppearanceSettings, CalendarSettings, EmailSettings, GeneralSettings, NotificationSettings, PasswordSettings, ProfileSettings } from "../../components/forms/settings";
import { WorkspaceHeader } from "../../components/workspace-header";
import { bookingEmailConfigured, pendingBookingEmails } from "../../../server/booking-email";
import { googleCalendarStatus } from "../../../server/google-calendar";
import { requireHost } from "../../../server/host-page";
import { Sharing } from "../../components/forms/sharing";
import { People } from "../../components/forms/people";
import { listPeople } from "../../../server/handover";
import { invitationLink, openInvitations } from "../../../server/invitations";
import { colleagues, sharedBy, sharedWith } from "../../../server/sharing";
import { forAdmins, sections, type SectionId } from "../../components/settings-sections";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ section: string }>; searchParams: Promise<{ calendar?: string }> };
export async function generateMetadata({ params }: Props) {
  const { section } = await params;
  return { title: sections[section as SectionId]?.label ?? "Settings" };
}

async function people(workspaceId: string) {
  const [here, invited] = await Promise.all([listPeople(workspaceId), openInvitations(workspaceId)]), now = Date.now();
  return {
    people: here.map(({ deactivatedAt, ...person }) => ({ ...person, active: !deactivatedAt })),
    invited: invited.map(({ id, email, role, expiresAt, sentAt }) => ({ id, email, role, link: invitationLink(id), sent: !!sentAt, until: expiresAt.toISOString(), ended: expiresAt.getTime() <= now })),
  };
}

async function sharing(workspaceId: string, me: string) {
  const [everybody, mine, theirs] = await Promise.all([colleagues(workspaceId, me), sharedBy(me), sharedWith(me)]);
  return { colleagues: everybody, mine, theirs: theirs.map(({ id, name, email, level }) => ({ id, name, email, level })) };
}

export default async function SectionPage({ params, searchParams }: Props) {
  const { section } = await params;
  if (!Object.hasOwn(sections, section)) notFound();
  const host = await requireHost(), id = section as SectionId, admin = host.role === "admin", ready = bookingEmailConfigured(), storage = !!process.env.NEANDER_STORAGE_BUCKET;
  if (!admin && forAdmins(id)) redirect("/settings/profile");
  return <>
    <WorkspaceHeader user={host} record={sections[id].label} />
    <SettingsFrame section={id} admin={admin}>
      {id === "profile" && <ProfileSettings host={{ id: host.id, name: host.name, email: host.email, timezone: host.timezone, username: host.username, image: host.image, emailUnconfirmed: host.emailUnconfirmed }} canEmail={ready} storage={storage} origin={new URL(process.env.DAYMARK_APP_URL!).host} />}
      {id === "password" && <PasswordSettings email={host.email} />}
      {id === "appearance" && <AppearanceSettings />}
      {id === "notifications" && <NotificationSettings enabled={host.bookingEmails} reminders={host.reminderEmails} team={host.teamEmails} ready={ready} unconfirmed={host.emailUnconfirmed} />}
      {id === "sharing" && <Sharing admin={admin} {...await sharing(host.workspace.id, host.id)} />}
      {id === "people" && <People me={host.id} timezone={host.timezone} canEmail={ready} {...await people(host.workspace.id)} />}
      {id === "general" && <GeneralSettings workspace={host.workspace} storage={storage} />}
      {id === "email" && <EmailSettings ready={ready} waiting={ready ? await pendingBookingEmails(host.workspace.id) : 0} />}
      {id === "calendar" && <CalendarSettings {...await googleCalendarStatus(host.id)} result={(await searchParams).calendar} />}
    </SettingsFrame>
  </>;
}
