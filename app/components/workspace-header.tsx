"use client";

import { createContext, useContext, useLayoutEffect } from "react";

export type PageInfo = {
  user: { id: string; image?: string; name: string; email: string };
  parent?: string;
  record?: string;
};
export const PageContext = createContext<(info: PageInfo) => void>(() => {});

// Keep the navigation mounted while server pages supply their authenticated breadcrumb.
export function WorkspaceHeader({ user: { id, image, name, email }, parent, record }: PageInfo) {
  const update = useContext(PageContext);
  useLayoutEffect(() => {
    update({ user: { id, image, name, email }, parent, record });
  }, [update, id, image, name, email, parent, record]);
  return null;
}
