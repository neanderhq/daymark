import { BrandMark } from "@/app/components/brand-mark";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LoginForm } from "../components/forms/auth-forms";
import { getAuth } from "../../server/auth";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (session) redirect("/dashboard");

  return (
    <main className="auth-shell">
      <div className="auth-column">
        <Link className="brand auth-brand" href="/"><BrandMark auth /><span data-ui="brand-name">Neander Meeting Booking</span></Link>
        <section className="auth-panel">
          <h1>Welcome back</h1>
          <p className="auth-intro">Log in to manage your availability and bookings.</p>
          <LoginForm />
        </section>
        <p className="auth-footnote">Your schedule, at your own pace.</p>
      </div>
    </main>
  );
}

export const metadata = { title: "Log in" };
