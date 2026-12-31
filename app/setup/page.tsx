import { redirect } from "next/navigation";
import { SetupForm } from "../components/forms/auth-forms";
import { openSealedEmail } from "../../server/publisher";
import { setupRequired } from "../../server/workspaces";

export const dynamic = "force-dynamic";
export const metadata = { title: "Set up your workspace", referrer: "no-referrer" };

export default async function SetupPage({ searchParams }: { searchParams: Promise<{ for?: string | string[] }> }) {
  if (!await setupRequired()) redirect("/login");
  return <SetupForm email={openSealedEmail((await searchParams).for)} />;
}
