"use client";

import { createContext, useContext, useLayoutEffect } from "react";

export type PageInfo = {
  user: { id: string; image?: string; name: string; email: string; role: "admin" | "member"; workspace: { name: string; logo: string | null } };
  parent?: string;
  record?: string;
};
export const PageContext = createContext<(info: PageInfo) => void>(() => {});

// Keep the navigation mounted while server pages supply their authenticated breadcrumb.
export function WorkspaceHeader({ user: { id, image, name, email, role, workspace }, parent, record }: PageInfo) {
  const update = useContext(PageContext), { name: place, logo } = workspace;
  useLayoutEffect(() => {
    update({ user: { id, image, name, email, role, workspace: { name: place, logo } }, parent, record });
  }, [update, id, image, name, email, role, place, logo, parent, record]);
  return null;
}
