import { Bell, CalendarSync, CircleUserRound, KeyRound, Mail, Settings2, Share2, SunMoon, Users } from "lucide-react";

export const sections = {
  profile: { icon: CircleUserRound, label: "Profile", help: "Guests see your name." },
  password: { icon: KeyRound, label: "Password", help: "You stay signed in here and are signed out everywhere else." },
  appearance: { icon: SunMoon, label: "Appearance", help: "Only on this device." },
  notifications: { icon: Bell, label: "Notifications", help: "Which emails you get." },
  sharing: { icon: Share2, label: "Sharing", help: "Choose who can open your bookings. Everybody else sees nothing, admins included." },
  people: { icon: Users, label: "People", help: "Everybody has their own event types, hours and bookings. Nobody sees a colleague’s unless that person shares them." },
  general: { icon: Settings2, label: "General", help: "The name at the top of the side panel, and the logo. Guests see the logo too." },
  email: { icon: Mail, label: "Email", help: "How this app sends messages to your team and your guests." },
  calendar: { icon: CalendarSync, label: "Calendar", help: "Keeps guests from booking when you are busy." },
} as const;
export type SectionId = keyof typeof sections;
export const settingGroups: { name: string; admins?: boolean; ids: SectionId[] }[] = [
  { name: "You", ids: ["profile", "password", "appearance", "notifications", "sharing", "calendar"] },
  { name: "Workspace", admins: true, ids: ["people", "general", "email"] },
];
export const forAdmins = (id: SectionId) => settingGroups.some(group => group.admins && group.ids.includes(id));
