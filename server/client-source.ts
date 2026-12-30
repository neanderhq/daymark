import { isIP } from "node:net";

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function ipv6Groups(address: string) {
  try {
    // URL canonicalizes the address and rewrites an embedded IPv4 part as two hex groups.
    const host = new URL(`http://[${address}]`).hostname.slice(1, -1);
    const [head, tail] = host.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
    const groups = [...left, ...zeros, ...right].map((group) => Number.parseInt(group, 16));
    return groups.length === 8 && groups.every((group) => Number.isInteger(group)) ? groups : null;
  } catch {
    return null;
  }
}

function ipv6Source(address: string) {
  const groups = ipv6Groups(address);
  if (!groups) return null;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  // One subscriber usually holds a whole /64, so count its addresses together.
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/**
 * The connecting client's address as recorded by Neander's load balancer, or null.
 *
 * Neander fills TRUSTED_CLIENT_IP_HEADER (binding `client_ip_header`) only where every
 * route to the app passes through a load balancer that overwrites that header. When the
 * variable is unset or a request lacks a single valid address, callers use their limits
 * that do not depend on the source. Client-controlled headers such as X-Forwarded-For are
 * never read here.
 */
export function trustedClientSource(headers: Headers, headerName = process.env.TRUSTED_CLIENT_IP_HEADER) {
  if (!headerName || !HEADER_NAME.test(headerName)) return null;
  const address = headers.get(headerName)?.trim() ?? "";
  const version = isIP(address);
  if (version === 4) return address;
  if (version === 6) return ipv6Source(address);
  return null;
}
