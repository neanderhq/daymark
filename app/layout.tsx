import { WorkspaceShell } from "./components/workspace-shell";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "./globals.css";
import "./style.css";
import type { ReactNode } from "react";
export const metadata = {
  title: "Neander Meeting Booking — thoughtful scheduling",
  description: "A calm home for your scheduling work.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body><WorkspaceShell>{children}</WorkspaceShell></body></html>;
}
