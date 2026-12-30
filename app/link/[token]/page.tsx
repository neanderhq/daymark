import { PublicBookingLink } from "../../components/public-booking-link";
import { bookingLinkTokenPattern, getPublicBookingLink } from "../../../server/booking-links";

export const dynamic = "force-dynamic";

export default async function BookingLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  // Only for the logo while the link opens. What is wrong with a link is said below.
  const link = bookingLinkTokenPattern.test(token) ? await getPublicBookingLink(token).catch(() => null) : null;
  return <PublicBookingLink token={token} logo={link?.pictures.logo} />;
}

export const metadata = { title: "Booking link" };
