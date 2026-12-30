"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  CalendarCheck, CalendarDays, ChartColumn, Clock, House, Link2, CalendarClock,
  Settings, Users, type LucideIcon,
} from "lucide-react";
import { sections } from "./workspace-routes";

const destinations = [
  { title: "Workspace", href: "/dashboard" },
  ...sections,
  { title: "Settings", href: "/settings" },
];
const icons: Record<string, LucideIcon> = {
  Workspace: House, "Event type": CalendarDays, Availability: Clock, Bookings: CalendarCheck,
  Contacts: Users, Polls: ChartColumn, Links: Link2, Settings,
};

import { AppShell } from "./app-shell";
import { PageContext, type PageInfo } from "./workspace-header";
import { useSignOut } from "./sign-out-button";
import { PageEnter } from "./motion";

const items = destinations.map(({title, href}) => ({ label: title, href, icon: icons[title] }));

function SignedIn({ children, path, section }: { children: ReactNode; path: string; section: typeof items[number] }) {
  const [info, setInfo] = useState<PageInfo>();
  const { signOut, pending, error } = useSignOut();
  const [target, setTarget] = useState<{ from: string; href: string }>();
  useEffect(() => setTarget(undefined), [path]);
  const crumbs = [{label: "Dashboard", href: "/dashboard"}, {label: section.label, href: info?.parent ?? section.href}];
  if (path !== section.href && info?.record) crumbs.push({label: info.record, href: path});
  return <PageContext.Provider value={setInfo}>
    <AppShell link={Link} brand={{name: "Neander Meeting Booking", href: "/dashboard", mark: <CalendarClock aria-hidden />}}
      groups={[{caption: "Scheduling", items: items.slice(0,-1)}]} manage={items.slice(-1)}
      account={info && {...info.user, role: "Host", signOut, signingOut: pending}}
      current={target?.from === path ? target.href : section.href}
      onNavigate={(_, href) => setTarget({from: path, href: href.split("?")[0]})}
      crumbs={crumbs}>
      {error && <p role="alert">{error}</p>}
      <PageEnter page={path}>{children}</PageEnter>
    </AppShell>
  </PageContext.Provider>;
}

export function WorkspaceShell({children}: {children: ReactNode}) {
  const path = usePathname();
  const section = items.find(({href}) => path === href || (href !== "/dashboard" && path.startsWith(href + "/")));
  return section ? <SignedIn path={path} section={section}>{children}</SignedIn> : children;
}
