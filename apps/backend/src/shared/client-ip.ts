import { isIP } from "node:net";

/**
 * Client address for rate limiting. With `trustProxyHops` = 0 the socket address is used and
 * X-Forwarded-For is ignored (anyone can send that header). With N trusted proxies in front, the N-th
 * entry from the right of X-Forwarded-For is the address the outermost trusted proxy saw.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | undefined,
  trustProxyHops: number,
): string {
  const socketIp = remoteAddress ?? "unknown";
  if (trustProxyHops <= 0 || !forwardedFor) return socketIp;
  const hops = forwardedFor
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const candidate = hops[hops.length - trustProxyHops];
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : socketIp;
}

/**
 * Key for per-IP limits: IPv4 as is (IPv4-mapped IPv6 unwrapped); IPv6 by its /64 prefix, because one
 * subscriber usually controls a whole /64 and could otherwise rotate addresses to dodge limits.
 */
export function rateLimitKeyForIp(ip: string): string {
  const bare = ip.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare);
  if (mapped?.[1]) return mapped[1];
  if (isIP(bare) === 4) return bare;
  if (isIP(bare) === 6) {
    const groups = expandIpv6(bare);
    if (groups) return `${groups.slice(0, 4).join(":")}::/64`;
  }
  return bare.length > 0 && bare.length <= 64 ? bare : "unknown";
}

function expandIpv6(ip: string): string[] | null {
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  if (tail.some((g) => g.includes(".")) || head.some((g) => g.includes("."))) {
    // Embedded IPv4 tail: counts as two groups; only the prefix matters here.
    const last = tail.length > 0 ? tail : head;
    last.splice(last.length - 1, 1, "0", "0");
  }
  const missing = 8 - head.length - tail.length;
  if (parts.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array<string>(parts.length === 2 ? missing : 0).fill("0"), ...tail];
  return groups.map((g) => g.replace(/^0+(?=.)/, "") || "0");
}
