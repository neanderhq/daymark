type PublicBookingTarget =
  | { kind: "retired" | "missing" }
  | { kind: "event"; host: { id: string }; event: { id: string; active: boolean } };

export class RetiredPublicBookingLinkError extends Error {}
export class StalePublicBookingDetailsError extends Error {}

export function requireCurrentPublicBooking(result: PublicBookingTarget, hostId: string, eventId: string | undefined) {
  if (result.kind === "retired") throw new RetiredPublicBookingLinkError();
  if (result.kind !== "event" || !result.event.active || result.host.id !== hostId || result.event.id !== eventId) {
    throw new StalePublicBookingDetailsError();
  }
}

export async function runLockedBookingWrite<T>(
  lockOwner: () => Promise<void>,
  recheck: { load: () => Promise<PublicBookingTarget>; hostId: string; eventId: string | undefined } | null,
  write: () => Promise<T>,
): Promise<T> {
  await lockOwner();
  if (recheck) requireCurrentPublicBooking(await recheck.load(), recheck.hostId, recheck.eventId);
  return write();
}
