import { redirect } from "next/navigation";

/** People join by invitation now. Old links still lead to the page that says so. */
export default function SignupPage() {
  redirect("/login");
}
