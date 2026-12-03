import { randomBytes } from "node:crypto";

const verifiedTokenPrefix = "verified-";
export const verifiedBookingReceiptPattern = /^verified-[A-Za-z0-9_-]{32}$/;
export const bookingReceiptPattern = /^(?:[A-Za-z0-9_-]{32}|[a-f0-9]{48}|verified-[A-Za-z0-9_-]{32})$/;

export function issueBookingReceipt(inviteeEmail: string, verifiedEmail?: string | null) {
  const token = randomBytes(24).toString("base64url");
  // The server issues this marker only for the matching verified identity.
  // Later actions use the stored receipt, and legacy receipts carry no proof.
  return inviteeEmail === verifiedEmail ? verifiedTokenPrefix + token : token;
}
