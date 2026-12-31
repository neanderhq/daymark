import { and, eq, isNull } from "drizzle-orm";

import { getDb } from "./db";
import { user, workspace } from "./schema";

/** Until the first person has set the app up there is no workspace. */
export async function setupRequired() {
  const [any] = await getDb().select({ id: workspace.id }).from(workspace).limit(1);
  return !any;
}

/** For an account that an older version opened while this one was being installed. It keeps to itself, as it did there. */
export async function openOwnWorkspace(owner: { id: string; oldWorkspaceName: string; oldWorkspaceLogo: string | null }) {
  const own = { workspaceId: owner.id, role: "admin" as const };
  await getDb().transaction(async (transaction) => {
    await transaction.insert(workspace).values({ id: owner.id, name: owner.oldWorkspaceName, logo: owner.oldWorkspaceLogo }).onConflictDoNothing();
    await transaction.update(user).set(own).where(and(eq(user.id, owner.id), isNull(user.workspaceId)));
  });
  return own;
}
