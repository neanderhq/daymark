"use client";

import type { ReactNode } from "react";
import { PageHeading } from "./app-shell";
import { SectionsFrame } from "./sections-frame";
import { sections, settingGroups, type SectionId } from "./settings-sections";

export function SettingsFrame({ section, admin, children }: { section: SectionId; admin: boolean; children: ReactNode }) {
  return <>
    <PageHeading title="Settings" />
    <SectionsFrame label="Settings" section={section} groups={settingGroups.filter(group => admin || !group.admins).map(({ name, ids }) => ({ name, items: ids.map(id => ({ id, href: `/settings/${id}`, ...sections[id] })) }))}>{children}</SectionsFrame>
  </>;
}
