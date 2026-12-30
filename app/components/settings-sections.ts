export const sections = {
  profile: { label: "Profile", help: "Guests see your name." },
  password: { label: "Password", help: "You stay signed in here and are signed out everywhere else." },
  appearance: { label: "Appearance", help: "Only on this device." },
  notifications: { label: "Notifications", help: "Which emails you get." },
  email: { label: "Email", help: "How this app sends messages to you and your guests." },
  calendar: { label: "Calendar", help: "Keeps guests from booking when you are busy." },
} as const;
export type SectionId = keyof typeof sections;
export const settingGroups: { name: string; ids: SectionId[] }[] = [
  { name: "You", ids: ["profile", "password", "appearance", "notifications"] },
  { name: "Workspace", ids: ["email", "calendar"] },
];
