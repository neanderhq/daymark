"use client";

import Link from "next/link";
import { Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tip } from "./tip";

export type RowAction = { label: string; onSelect?: () => void; href?: string; destructive?: boolean };

export function RowMenu({ name, actions }: { name: string; actions: (RowAction | false | null | undefined)[] }) {
  const shown = actions.filter(action => !!action);
  const item = (action: RowAction) => <DropdownMenuItem key={action.label} variant={action.destructive ? "destructive" : "default"} asChild={!!action.href} onSelect={action.onSelect}>
    {action.href ? <Link href={action.href}>{action.label}</Link> : action.label}
  </DropdownMenuItem>;
  return <DropdownMenu modal={false}>
    <Tip label="More actions"><DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="icon" data-row-more="" aria-label={`More actions for ${name}`}><Ellipsis aria-hidden /></Button>
    </DropdownMenuTrigger></Tip>
    <DropdownMenuContent align="end">
      {shown.filter(action => !action.destructive).map(item)}
      {shown.some(action => action.destructive) && shown.some(action => !action.destructive) && <DropdownMenuSeparator />}
      {shown.filter(action => action.destructive).map(item)}
    </DropdownMenuContent>
  </DropdownMenu>;
}
