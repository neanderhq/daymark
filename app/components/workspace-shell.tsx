"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import {
  CalendarCheck, CalendarDays, ChartColumn, Clock, House, Link2, Menu,
  PanelLeftClose, Settings, Users, type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { BrandMark } from "./brand-mark";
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

export function useDestination() {
  const path = usePathname();
  return destinations.find(({ href }) => path === href || (href !== "/dashboard" && path.startsWith(href + "/")));
}

function Brand() {
  return <div className="flex items-center gap-2 text-sm font-semibold">
    <BrandMark /><span data-ui="brand-name">Neander Meeting Booking</span>
  </div>;
}

function Destinations({ rail = false, onNavigate }: { rail?: boolean; onNavigate?: () => void }) {
  const current = useDestination();
  return <nav aria-label="Workspace" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2 pt-3">
    {destinations.map(({ href, title }) => {
      const Icon = icons[title];
      const link = <Link key={href} href={href} aria-label={title} onClick={onNavigate}
        aria-current={current?.href === href ? "page" : undefined}
        className={`flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-sm hover:bg-sidebar-accent aria-current:bg-muted aria-current:font-semibold max-md:h-11 ${href === "/settings" ? "mt-auto" : ""}`}>
        <Icon aria-hidden size={16} className="shrink-0" />
        {!rail && <span className="truncate">{title}</span>}
      </Link>;
      return rail ? <Tooltip key={href}>
        <TooltipTrigger asChild>{link}</TooltipTrigger>
        <TooltipContent side="right">{title}</TooltipContent>
      </Tooltip> : link;
    })}
  </nav>;
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const current = useDestination();
  const [rail, setRail] = useState(false);
  if (!current) return children;
  const label = rail ? "Expand sidebar" : "Collapse sidebar";
  return <TooltipProvider>
    <div className="workspace-layout" data-rail={rail}>
      <aside className="workspace-sidebar hidden flex-col bg-sidebar md:flex" aria-label="Neander Meeting Booking">
        <div className="flex h-14 shrink-0 items-center justify-between border-b px-2">
          {!rail && <Brand />}
          <Tooltip>
            <TooltipTrigger asChild>
              <button data-ui="rail-toggle" className={`group grid size-7 place-items-center rounded-full hover:bg-sidebar-accent ${rail ? "mx-auto" : ""}`}
                type="button" aria-label={label} aria-expanded={!rail} onClick={() => setRail(!rail)}>
                {rail ? <BrandMark expandable /> : <PanelLeftClose aria-hidden size={16} />}
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">{label}</TooltipContent>
          </Tooltip>
        </div>
        <Destinations rail={rail} />
      </aside>
      {children}
    </div>
  </TooltipProvider>;
}

export function MobileNavigation() {
  const [open, setOpen] = useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger aria-label="Open navigation" className="grid size-11 shrink-0 place-items-center md:hidden">
      <Menu size={18} aria-hidden />
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="workspace-drawer">
      <DialogTitle className="sr-only">Neander Meeting Booking navigation</DialogTitle>
      <div className="flex h-14 shrink-0 items-center border-b px-2"><Brand /></div>
      <Destinations onNavigate={() => setOpen(false)} />
    </DialogContent>
  </Dialog>;
}
