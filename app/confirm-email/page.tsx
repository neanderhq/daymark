import { ConfirmEmail } from "../components/forms/auth-forms";

export const metadata = { title: "Confirm your email address", referrer: "no-referrer", robots: { index: false, follow: false } };

export default function ConfirmEmailPage() {
  return <ConfirmEmail />;
}
