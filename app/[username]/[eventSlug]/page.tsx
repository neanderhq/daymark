import { PublicBooking } from "../../components/public-booking";
import { PublicPage } from "../../components/public-page";
import { normalizeSlug } from "../../../server/profile-validation";
import { getPublicEvent } from "../../../server/public-usernames";
import { publicPictures } from "../../../server/public-pictures";
import { getSchedule } from "../../../server/slots";
import { bookingEmailConfigured } from "../../../server/booking-email";
import { getQuestions } from "../../../server/scheduling";

export const dynamic = "force-dynamic";

export default async function PublicEventPage({ params }: { params: Promise<{ username: string; eventSlug: string }> }) {
  const { username, eventSlug } = await params;
  const publicUsername = normalizeSlug(username);
  const publicEventSlug = normalizeSlug(eventSlug);
  const result = publicUsername === null || publicEventSlug === null
    ? undefined
    : await getPublicEvent(publicUsername, publicEventSlug);

  if (publicUsername === null || publicEventSlug === null || result?.kind !== "event" || !result.event.active) {
    const retired = result?.kind === "retired";
    return <PublicPage title={retired ? "This booking link no longer works" : "This booking page isn’t available"}
      note={retired ? "Ask the host for a new one." : "The link may be wrong, or this host isn’t taking bookings right now. Ask the host for a new one."} />;
  }

  const { event, host } = result;
  const [questions, { rules }] = await Promise.all([getQuestions(event.id), getSchedule(host.id, event.id)]);
  return <PublicBooking host={{ name: host.name, username: host.username ?? publicUsername, ...publicPictures(host) }} meeting={event} username={publicUsername} eventSlug={publicEventSlug}
    questions={questions} horizonDays={rules.bookingHorizonDays} requiresCode={event.requireEmailCode} bringsOthers={event.bringsOthers} canSendEmail={bookingEmailConfigured()} />;
}

export const metadata = { title: "Schedule a meeting" };
