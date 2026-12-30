"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PageHeading } from "./app-shell";
import { SlideMark } from "./motion";
import { PageLoader } from "./page-loader";
import { sections, settingGroups, type SectionId } from "./settings-sections";

export function SettingsFrame({ section, admin, children }: { section: SectionId; admin: boolean; children: ReactNode }) {
  const path = usePathname(), menu = useRef<HTMLElement>(null);
  const [target, setTarget] = useState(section);
  useEffect(() => setTarget(section), [section, path]);
  // On a slow line the next section may not even have its loader yet.
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (target === section) return setLate(false);
    const timer = setTimeout(() => setLate(true), 300);
    return () => clearTimeout(timer);
  }, [target, section]);
  // On a phone the menu is one row that scrolls: the open section stays in view.
  useEffect(() => {
    const row = menu.current, item = row?.querySelector<HTMLElement>("[aria-current=page]");
    if (row && item && row.scrollWidth > row.clientWidth) row.scrollLeft = item.offsetLeft - (row.clientWidth - item.offsetWidth) / 2;
  }, [section]);
  return <>
    <PageHeading title="Settings" />
    <div data-settings="">
      <nav ref={menu} aria-label="Settings" data-stick="" data-slide-track="">
        <SlideMark className="" />
        {settingGroups.filter(group => admin || !group.admins).map(group => <div key={group.name} role="group" aria-label={group.name}>
          <p>{group.name}</p>
          {group.ids.map(id => { const { icon: Icon, label } = sections[id]; return <Link key={id} href={`/settings/${id}`} aria-current={id === target ? "page" : undefined} onNavigate={() => setTarget(id)}><Icon aria-hidden />{label}</Link>; })}
        </div>)}
      </nav>
      <section aria-labelledby="section-title">
        <div data-section-head=""><h2 id="section-title">{sections[late ? target : section].label}</h2><p>{sections[late ? target : section].help}</p></div>
        {late && <PageLoader label="Loading settings" />}
        <div hidden={late}>{children}</div>
      </section>
    </div>
  </>;
}
