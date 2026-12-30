"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Tip } from "./tip";

/** Which part of a long list is shown, with the way to the next one. Nothing for a list of one page. */
export function Pages({ page, pageSize, total, href, onPage }: { page: number; pageSize: number; total: number; href?: (page: number) => string; onPage?: (page: number) => void }) {
  if (total <= pageSize) return null;
  const last = Math.ceil(total / pageSize);
  const step = (to: number, label: string, Icon: typeof ChevronLeft) => {
    const off = to < 1 || to > last;
    return <Tip label={label}>{href && !off
      ? <Button asChild variant="outline" size="icon" data-action="secondary"><Link href={href(to)} scroll={false} aria-label={label}><Icon aria-hidden /></Link></Button>
      : <Button type="button" variant="outline" size="icon" data-action="secondary" aria-label={label} disabled={off} onClick={() => onPage?.(to)}><Icon aria-hidden /></Button>}</Tip>;
  };
  return <nav aria-label="Pages" data-pages="">
    <span>{((page - 1) * pageSize + 1).toLocaleString("en")}–{Math.min(page * pageSize, total).toLocaleString("en")} of {total.toLocaleString("en")}</span>
    {step(page - 1, "Previous page", ChevronLeft)}{step(page + 1, "Next page", ChevronRight)}
  </nav>;
}
