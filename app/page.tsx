import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "../server/auth";

export const dynamic = "force-dynamic";

export default async function Start() {
  redirect(await getAuth().api.getSession({ headers: await headers() }) ? "/dashboard" : "/login");
}
