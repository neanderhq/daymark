import type { ReactNode } from "react";
import { InitialsAvatar } from "./initials-avatar";

/** One calm page for guests: who it is with and what it is about, then what they can do. */
export function PublicPage({ host, seed, title, status, facts, note, children }: {
  host?: string; /** Keeps the host's color the same on every page. */ seed?: string | null; title: string; status?: ReactNode; facts?: ReactNode; note?: ReactNode; children?: ReactNode;
}) {
  return <main data-public="">
    <header>
      {host && <p data-host=""><InitialsAvatar id={seed} name={host} /><span>{host}</span></p>}
      <div data-title-row=""><h1>{title}</h1>{status}</div>
      {facts}
      {note && <p>{note}</p>}
    </header>
    {children}
  </main>;
}
