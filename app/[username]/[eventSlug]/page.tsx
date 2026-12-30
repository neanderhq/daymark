import { BookingWidget } from "../../components/booking-widget";
import { Card, PageHeader } from "../../components/ui";
import { normalizeSlug } from "../../../server/profile-validation";
import { getPublicEvent } from "../../../server/public-usernames";
import { getAvailabilityRules } from "../../../server/slots";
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
    return (
      <main className="app-shell">
        <div className="dashboard-content scheduling-content public-booking-content">
          <PageHeader
            eyebrow="Booking"
            title={retired ? "This booking link has been retired" : "This booking page isn’t available"}
            description={retired ? undefined : "The link may be wrong, or this host isn’t taking bookings right now."}
          />
          <Card className="scheduling-card">
            <p>{retired ? "Contact the host for a new link." : "Check the link, or contact the host for a new one."}</p>
          </Card>
        </div>
      </main>
    );
  }

  const { event, host } = result;
  const questions = await getQuestions(host.id);
  const rules = await getAvailabilityRules(host.id);

  return (
    <main className="app-shell">
      <div className="dashboard-content scheduling-content public-booking-content">
        <PageHeader eyebrow="Booking" title={event.name} description={`With ${host.name}`} />
        <div className="booking-page-grid">
          <Card className="scheduling-card booking-details">
            <p><span className="field-label">Host</span> {host.name}</p>
            <p><span className="field-label">Duration</span> {event.durationMinutes} minutes</p>
            {event.description && <p><span className="field-label">About</span> {event.description}</p>}
            {event.location && <p><span className="field-label">Location</span> {event.location}</p>}
          </Card>
          <Card className="scheduling-card">
            <BookingWidget
              username={publicUsername}
              eventSlug={publicEventSlug}
              durationMinutes={event.durationMinutes}
              questions={questions}
              timezones={Intl.supportedValuesOf("timeZone")}
              horizonDays={rules.bookingHorizonDays}
              canSendCode={bookingEmailConfigured()}
              hostName={host.name}
            />
          </Card>
        </div>
      </div>
    </main>
  );
}

export const metadata = { title: "Schedule a meeting" };
