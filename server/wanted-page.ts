export const wantedPageHeader = "x-daymark-page";

/** The page somebody wanted before signing in. Only pages behind the sign-in, so a link can never lead elsewhere. */
export function wantedPage(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2000 || !/^\/(dashboard|settings)([/?]|$)/.test(value)) return;
  const url = new URL(value, "http://app.invalid");
  if (url.origin !== "http://app.invalid" || !/^\/(dashboard|settings)(\/|$)/.test(url.pathname)) return;
  return url.pathname + url.search;
}
