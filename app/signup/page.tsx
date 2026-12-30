import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { SignupForm } from "../components/forms/auth-forms";
import { getAuth } from "../../server/auth";

export const dynamic = "force-dynamic";

export default async function SignupPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (session) redirect("/dashboard");

  return <SignupForm />;
}

export const metadata = { title: "Create account" };
