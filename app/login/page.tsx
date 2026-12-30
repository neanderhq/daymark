import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LoginForm } from "../components/forms/auth-forms";
import { getAuth } from "../../server/auth";
import { setupRequired } from "../../server/workspaces";
import { wantedPage } from "../../server/wanted-page";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = wantedPage((await searchParams).next);
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (session) redirect(next ?? "/dashboard");
  if (await setupRequired()) redirect("/setup");

  return <LoginForm next={next} />;
}

export const metadata = { title: "Sign in" };
