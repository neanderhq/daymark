import { CalendarClock, PanelLeftOpen } from "lucide-react";

export function BrandMark({ auth = false, expandable = false }: { auth?: boolean; expandable?: boolean }) {
  return (
    <span data-ui="brand-mark" className={`grid shrink-0 place-items-center rounded-full bg-blue-100 text-blue-900 ${auth ? "size-11" : "size-7"}`}>
      <CalendarClock aria-hidden size={auth ? 24 : 16} className={expandable ? "group-hover:hidden group-focus-visible:hidden" : undefined} />
      {expandable && <PanelLeftOpen aria-hidden size={16} className="hidden group-hover:block group-focus-visible:block" />}
    </span>
  );
}
