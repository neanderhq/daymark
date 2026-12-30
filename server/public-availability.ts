import { availabilityPayload } from "./calendar-availability";
import { googleBusyForDates } from "./google-calendar";
import { getAvailableProposedStarts, getAvailableSlotsForDates } from "./slots";
import { getDateInTimezone } from "./timezone";

export async function publicAvailability(query: {
  hostId: string;
  eventTypeId?: string | null;
  hostTimezone: string;
  durationMinutes: number;
  dates: string[];
  timezone: string;
  month: boolean;
  excludeBookingId?: string;
  applySchedulingLimits?: boolean;
  proposedStarts?: Date[];
}) {
  const dateFor = (start: Date) => getDateInTimezone(start, query.timezone);
  const loadBusyTimes = (starts: Date[]) => {
    const dates = [...new Set(starts.map(dateFor))].sort();
    return googleBusyForDates(query.hostId, dates);
  };
  const starts = query.proposedStarts
    ? await getAvailableProposedStarts({
        ...query,
        starts: query.proposedStarts.filter(start => query.dates.includes(dateFor(start))),
        loadBusyTimes,
      })
    : await getAvailableSlotsForDates({ ...query, loadBusyTimes });
  const byDate = Map.groupBy(starts, dateFor);
  return availabilityPayload(query.dates, query.month, async date => byDate.get(date) ?? []);
}
