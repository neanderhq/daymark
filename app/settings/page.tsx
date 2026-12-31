import { redirect } from "next/navigation";

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ calendar?: string }> }) {
  const { calendar } = await searchParams;
  redirect(calendar ? `/settings/calendar?calendar=${encodeURIComponent(calendar)}` : "/settings/profile");
}
