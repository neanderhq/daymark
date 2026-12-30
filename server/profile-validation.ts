export const invalidNameMessage = "Name must be between 1 and 80 characters.";
export const invalidEmailMessage = "Enter a valid email address.";
export const reservedUsernameMessage = "The app uses this name itself. Choose another one.";
export const invalidTimezoneMessage = "Choose a time zone from the list.";
export const invalidSlugMessage = "Use only small letters, numbers and single hyphens, such as maya-chen.";

const reservedUsernames = new Set(["api", "booking", "booking-links", "confirm-email", "dashboard", "forgot-password", "invite", "link", "login", "polls", "ready", "reset-password", "settings", "setup", "signup"]);

export function normalizeUserName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= 80 ? name : null;
}

export function normalizeWorkspaceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name.length >= 1 && name.length <= 80 && !/\p{Cc}/u.test(name) ? name : null;
}

export function isReservedUsername(value: string): boolean {
  return reservedUsernames.has(value);
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/.test(email) && email.length >= 1 && email.length <= 254 ? email : null;
}

/** The first rule a rejected URL ending breaks, and how to fix it. */
export function slugProblem(value: unknown): string {
  const slug = typeof value === "string" ? value.trim() : "";
  if (!slug) return "Enter at least one letter or number.";
  if (/[A-Z]/.test(slug)) return "Use lowercase letters instead of capitals.";
  if (/\s/.test(slug)) return "Use hyphens instead of spaces.";
  if (/[^a-z0-9-]/.test(slug)) return "Use only letters, numbers, and hyphens.";
  if (/^-|-$/.test(slug)) return "Start and end with a letter or number, not a hyphen.";
  if (slug.includes("--")) return "Use one hyphen at a time.";
  if (slug.length > 64) return "Use 64 characters or fewer.";
  return invalidSlugMessage;
}

export function normalizeSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const slug = value.trim();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 64 ? slug : null;
}
