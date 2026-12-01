import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-700.css";
import "./globals.css";
import "./style.css";
import type { ReactNode } from "react";
export const metadata = {
  title: "Daymark — thoughtful scheduling",
  description: "A calm home for your scheduling work.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
