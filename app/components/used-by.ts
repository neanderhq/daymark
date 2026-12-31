/** Which event types use some hours. Pages on the server say it too. */
export const usedBy = (used: string[]) => used.length ? `Used by ${used.join(", ")}` : "Not used yet";
