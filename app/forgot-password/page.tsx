import { ForgotPassword } from "../components/forms/password-recovery";
import { passwordResetAvailable } from "../../server/password-reset";

export const dynamic = "force-dynamic";

export default function ForgotPasswordPage() {
  return <ForgotPassword available={passwordResetAvailable()} />;
}

export const metadata = { title: "Forgot password" };
