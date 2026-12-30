import { WorkspaceHeader } from "@/app/components/workspace-header";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { BookingEmailSettings } from "../components/forms/booking-email-settings";
import { GoogleCalendarSettings } from "../components/forms/google-calendar-settings";
import { ProfileForm } from "../components/forms/profile-form";
import { PasswordForm } from "../components/forms/password-form";
import { ProfilePhotoForm } from "../components/forms/profile-photo-form";
import { Card, PageHeader } from "../components/ui";
import { getAuth } from "../../server/auth";
import { bookingEmailConfigured, pendingBookingEmails } from "../../server/booking-email";
import { getDb } from "../../server/db";
import { googleCalendarStatus } from "../../server/google-calendar";
import { user } from "../../server/schema";

export const dynamic = "force-dynamic";

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ calendar?: string }> }) {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) redirect("/login");
  const [profile] = await getDb()
    .select({ name: user.name, email: user.email, timezone: user.timezone, image: user.image, bookingEmails: user.bookingEmails })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  if (!profile) redirect("/login");
  const emailConfigured = bookingEmailConfigured();
  const pending = emailConfigured ? await pendingBookingEmails(session.user.id) : 0;
  const calendar = await googleCalendarStatus(session.user.id);
  const { calendar: result } = await searchParams;

  return (
    <div className="app-shell">
      <WorkspaceHeader user={{ id: session.user.id, image: session.user.image ?? undefined, name: session.user.name, email: session.user.email }} />
      <div className="settings-content">
        <PageHeader eyebrow="Your account" title="Profile settings" description="Keep your name, email, and time zone up to date." />
        <Card className="settings-card"><ProfileForm profile={profile} /></Card>
        <Card className="settings-card"><ProfilePhotoForm image={profile.image} /></Card>
        <Card className="settings-card"><h2>Password</h2><PasswordForm email={profile.email} /></Card>
        <Card className="settings-card"><BookingEmailSettings configured={emailConfigured} pending={pending} enabled={profile.bookingEmails} /></Card>
        <Card className="settings-card"><GoogleCalendarSettings {...calendar} result={result} /></Card>
      </div>
    </div>
  );
}

export const metadata = { title: "Settings" };
