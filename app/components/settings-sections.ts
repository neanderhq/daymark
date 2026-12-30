import { Bell, CalendarSync, CircleUserRound, KeyRound, Mail, Settings2, SunMoon } from "lucide-react";

export const sections = {
  profile: { icon: CircleUserRound, label: "Profile", help: "Guests see your name." },
  password: { icon: KeyRound, label: "Password", help: "You stay signed in here and are signed out everywhere else." },
  appearance: { icon: SunMoon, label: "Appearance", help: "Only on this device." },
  notifications: { icon: Bell, label: "Notifications", help: "Which emails you get." },
  general: { icon: Settings2, label: "General", help: "The name at the top of the side panel, and the logo. Guests see the logo too." },
  email: { icon: Mail, label: "Email", help: "How this app sends messages to you and your guests." },
  calendar: { icon: CalendarSync, label: "Calendar", help: "Keeps guests from booking when you are busy." },
} as const;
export type SectionId = keyof typeof sections;
export const settingGroups: { name: string; ids: SectionId[] }[] = [
  { name: "You", ids: ["profile", "password", "appearance", "notifications"] },
  { name: "Workspace", ids: ["general", "email", "calendar"] },
];
