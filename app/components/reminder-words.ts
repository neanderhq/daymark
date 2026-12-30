export const reminderChoices = [10, 15, 30, 60, 120, 240, 1440, 2880, 4320, 10080];
/** "1 day", "2 hours", "90 minutes". */
export function span(minutes: number) {
  const [size, unit] = ([[10080, "week"], [1440, "day"], [60, "hour"]] as const).find(([size]) => minutes % size === 0) ?? [1, "minute"];
  return `${minutes / size} ${unit}${minutes === size ? "" : "s"}`;
}
export const listed = (words: string[]) => words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
