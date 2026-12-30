import { notFound } from "next/navigation";

import { SettingsFrame } from "../../components/settings-frame";
import { AppearanceSettings, CalendarSettings, EmailSettings, GeneralSettings, NotificationSettings, PasswordSettings, ProfileSettings } from "../../components/forms/settings";
import { WorkspaceHeader } from "../../components/workspace-header";
import { bookingEmailConfigured, pendingBookingEmails } from "../../../server/booking-email";
import { googleCalendarStatus } from "../../../server/google-calendar";
import { requireHost } from "../../../server/host-page";
import { sections, type SectionId } from "../../components/settings-sections";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ section: string }>; searchParams: Promise<{ calendar?: string }> };
export async function generateMetadata({ params }: Props) {
  const { section } = await params;
  return { title: sections[section as SectionId]?.label ?? "Settings" };
}

export default async function SectionPage({ params, searchParams }: Props) {
  const { section } = await params;
  if (!Object.hasOwn(sections, section)) notFound();
  const host = await requireHost(), id = section as SectionId, ready = bookingEmailConfigured(), storage = !!process.env.NEANDER_STORAGE_BUCKET;
  return <>
    <WorkspaceHeader user={host} record={sections[id].label} />
    <SettingsFrame section={id}>
      {id === "profile" && <ProfileSettings host={{ id: host.id, name: host.name, email: host.email, timezone: host.timezone, username: host.username, image: host.image }} storage={storage} origin={new URL(process.env.DAYMARK_APP_URL!).host} />}
      {id === "password" && <PasswordSettings email={host.email} />}
      {id === "appearance" && <AppearanceSettings />}
      {id === "notifications" && <NotificationSettings enabled={host.bookingEmails} ready={ready} />}
      {id === "general" && <GeneralSettings workspace={host.workspace} storage={storage} />}
      {id === "email" && <EmailSettings ready={ready} waiting={ready ? await pendingBookingEmails(host.id) : 0} />}
      {id === "calendar" && <CalendarSettings {...await googleCalendarStatus(host.id)} result={(await searchParams).calendar} />}
    </SettingsFrame>
  </>;
}
