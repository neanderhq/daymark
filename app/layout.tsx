import { WorkspaceShell } from "./components/workspace-shell";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "./globals.css";
import "./style.css";
import "./motion.css";
import "./actions-and-data.css";
import "./standard.css";
import "./loader.css";
import { Tips } from "./components/tip";
import { backScript } from "./components/back-script";
import { themeScript } from "./components/theme";
import type { ReactNode } from "react";
export const metadata = {
  title: {default: "Neander Meeting Booking", template: "%s · Neander Meeting Booking"},
  description: "Let people book a meeting with you.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{ __html: themeScript + ";" + backScript }} /></head><body><Tips><WorkspaceShell>{children}</WorkspaceShell></Tips></body></html>;
}
