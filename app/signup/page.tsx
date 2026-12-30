import { BrandMark } from "@/app/components/brand-mark";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { SignupForm } from "../components/forms/auth-forms";
import { Card } from "../components/ui";
import { getAuth } from "../../server/auth";

export const dynamic = "force-dynamic";

export default async function SignupPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (session) redirect("/dashboard");

  return (
    <main className="auth-shell">
      <div className="auth-column">
        <Link className="brand auth-brand" href="/"><BrandMark auth /><span data-ui="brand-name">Neander Meeting Booking</span></Link>
        <Card className="auth-panel">
          <h1>Create your account</h1>
          <p className="auth-intro">Set your hours and share a link people can use to book time with you.</p>
          <SignupForm />
        </Card>
        <p className="auth-footnote">Your schedule, at your own pace.</p>
      </div>
    </main>
  );
}

export const metadata = { title: "Create account" };
