"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { SlideMark } from "./motion";
import { PageLoader } from "./page-loader";

export type Section = { id: string; href: string; label: string; help?: string; icon: ComponentType<{ "aria-hidden"?: boolean }> };

/** A page with its own menu beside one section. */
export function SectionsFrame({ label, groups, section, children }: { /** What the menu is for. */ label: string; groups: { name?: string; items: Section[] }[]; section: string; children: ReactNode }) {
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
  const shown = groups.flatMap(group => group.items).find(({ id }) => id === (late ? target : section))!;
  return <div data-settings="">
    <nav ref={menu} aria-label={label} data-stick="" data-slide-track="">
      <SlideMark className="" />
      {groups.map((group, index) => <div key={index} {...(group.name ? { role: "group", "aria-label": group.name } : {})}>
        {group.name && <p>{group.name}</p>}
        {group.items.map(({ id, href, icon: Icon, label }) => <Link key={id} href={href} aria-current={id === target ? "page" : undefined} onNavigate={() => setTarget(id)}><Icon aria-hidden />{label}</Link>)}
      </div>)}
    </nav>
    <section aria-labelledby="section-title">
      <div data-section-head=""><h2 id="section-title">{shown.label}</h2>{shown.help && <p>{shown.help}</p>}</div>
      {late && <PageLoader label={`Loading ${label.toLowerCase()}`} />}
      <div hidden={late}>{children}</div>
    </section>
  </div>;
}
