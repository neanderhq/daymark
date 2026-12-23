"use client";

import { BrandMark } from "./brand-mark";
import Link from "next/link";
import { ChevronDown, Settings } from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SignOutButton } from "./sign-out-button";
import { MobileNavigation, useDestination } from "./workspace-shell";

export function WorkspaceHeader({ user, parent, record }: {
  user: { name: string; email: string };
  parent?: string;
  record?: string;
}) {
  const section = useDestination();
  const initials = user.name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase();
  return (
    <header data-ui="shell-header" className="app-header workspace-header">
      <MobileNavigation />
      <nav className="flex min-w-0 flex-1 items-center gap-2 text-sm" aria-label="Breadcrumb">
        <Link href="/dashboard" className={`inline-flex shrink-0 items-center gap-2 text-muted-foreground hover:underline max-md:min-h-11 max-md:font-semibold max-md:text-foreground ${record ? "max-sm:hidden" : ""}`} aria-label="Neander Meeting Booking dashboard">
          <span className="md:hidden"><BrandMark /></span>
          <span data-ui="brand-name">Neander Meeting Booking</span>
        </Link>
        <span aria-hidden className={`text-muted-foreground ${record ? "max-sm:hidden" : ""}`}>/</span>
        {record && section ? <>
          <Link href={parent ?? section.href} className="text-muted-foreground hover:underline">{section.title}</Link>
          <span aria-hidden className="text-muted-foreground">/</span>
          <span aria-current="page" className="truncate">{record}</span>
        </> : <span aria-current="page" className="truncate">{section?.title}</span>}
      </nav>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger data-ui="account" className="flex h-11 shrink-0 items-center gap-1 rounded-lg px-1 hover:bg-muted" aria-label={`Account menu for ${user.name}`}>
          <span data-ui="avatar" className="grid size-8 place-items-center rounded-full bg-teal-100 text-xs font-semibold text-teal-900">{initials || "?"}</span>
          <ChevronDown size={16} className="text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" aria-label="Account" className="w-60 max-w-[calc(100vw-24px)]">
          <DropdownMenuLabel className="break-all">{user.name}<div className="text-sm font-normal text-muted-foreground">{user.email}</div></DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild><Link href="/settings"><Settings aria-hidden />Settings</Link></DropdownMenuItem>
          <DropdownMenuSeparator />
          <SignOutButton />
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}
