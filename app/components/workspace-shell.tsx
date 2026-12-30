"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { CalendarCheck, CalendarClock, CalendarDays, ChartColumn, Clock, House, Link2, Settings, Users, type LucideIcon } from "lucide-react";
import Loading from "../dashboard/loading";
import { AppShell } from "./app-shell";
import { KeepWarm } from "./keep-warm";
import { PageEnter } from "./motion";
import { Notices } from "./notices";
import { useSignOut } from "./sign-out-button";
import { PageContext, type PageInfo } from "./workspace-header";
import { groups } from "./workspace-routes";

const icons: Record<string, LucideIcon> = {
  Home: House, Bookings: CalendarCheck, Contacts: Users, "Event types": CalendarDays, Links: Link2, Polls: ChartColumn, Availability: Clock,
};
const manage = [{ label: "Settings", href: "/settings", icon: Settings }];
const menu = groups.map(group => ({ ...group, items: group.items.map(item => ({ ...item, icon: icons[item.label] })) }));
const places = [...menu, { caption: "Manage", items: manage }].flatMap(({ caption, items }) => items.map(item => ({ ...item, caption })));

function SignedIn({ children, path, place }: { children: ReactNode; path: string; place: typeof places[number] }) {
  const router = useRouter();
  const [info, setInfo] = useState<PageInfo>();
  const { signOut, pending, error } = useSignOut();
  const [target, setTarget] = useState<{ from: string; href: string }>();
  useEffect(() => setTarget(undefined), [path]);
  // On a slow line the next page may not even have its loader yet, so the shell shows one.
  const leaving = target?.from === path && target.href !== place.href, [late, setLate] = useState(false);
  useEffect(() => {
    if (!leaving) return setLate(false);
    const timer = setTimeout(() => setLate(true), 300);
    return () => clearTimeout(timer);
  }, [leaving]);
  // Neighbouring pages are fetched ahead, so a press answers at once.
  useEffect(() => { for (const { href } of places) router.prefetch(href); }, [router]);
  const crumbs: { label: string; href?: string }[] = place.label === "Home" ? [{ label: "Home" }]
    : [{ label: place.caption }, { label: place.label, href: info?.parent ?? place.href }];
  if (path !== place.href && info?.record) crumbs.push({ label: info.record });
  const { workspace = { name: "" }, ...person } = info?.user ?? { id: "", name: "", email: "", role: undefined };
  return <PageContext.Provider value={setInfo}>
    <KeepWarm path={path} />
    {/* The places of the person and the workspace are kept until the page says who it is. */}
    {!info && <span hidden data-person-waiting="" />}
    <AppShell link={Link} brand={{ name: "Neander Meeting Booking", href: "/dashboard", mark: <CalendarClock aria-hidden /> }} workspace={workspace}
      groups={menu} manage={manage}
      account={{ ...person, page: { href: "/settings/profile", label: "My account" }, role: person.role ? person.role === "admin" ? "Admin" : "Member" : "", signOut, signingOut: pending }}
      current={target?.from === path ? target.href : place.href}
      onNavigate={(_, href) => setTarget({ from: path, href: places.find(item => item.href === href.split("?")[0])?.href ?? place.href })}
      crumbs={crumbs}>
      {error && <p role="alert">{error}</p>}
      {leaving && late && <div data-leaving=""><Loading /></div>}
      <PageEnter page={place.href === "/settings" ? "/settings" : path}>{children}</PageEnter>
    </AppShell>
    <Notices />
  </PageContext.Provider>;
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const place = places.find(({ href }) => path === href || (href !== "/dashboard" && path.startsWith(href + "/")));
  return place ? <SignedIn path={path} place={place}>{children}</SignedIn> : children;
}
