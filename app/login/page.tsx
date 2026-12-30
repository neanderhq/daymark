import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LoginForm } from "../components/forms/auth-forms";
import { getAuth } from "../../server/auth";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (session) redirect("/dashboard");

  return <LoginForm />;
}

export const metadata = { title: "Sign in" };
