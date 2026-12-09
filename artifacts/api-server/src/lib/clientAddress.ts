import { BlockList, isIP } from "node:net";
import type { Request } from "express";

/**
 * Cloudflare's published edge ranges (https://www.cloudflare.com/ips/).
 * Production sits behind Cloudflare, so req.ip (the address Railway's proxy
 * saw) is a Cloudflare edge and the visitor is in cf-connecting-ip. Anyone can
 * send that header, so it is only believed when the request really came from
 * a Cloudflare edge (audit S-16).
 */
const CLOUDFLARE_V4 = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];
const CLOUDFLARE_V6 = [
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

const cloudflare = new BlockList();
for (const r of CLOUDFLARE_V4) { const [a, n] = r.split("/"); cloudflare.addSubnet(a, Number(n), "ipv4"); }
for (const r of CLOUDFLARE_V6) { const [a, n] = r.split("/"); cloudflare.addSubnet(a, Number(n), "ipv6"); }

/** "::ffff:1.2.3.4" → "1.2.3.4". */
function plain(ip: string): string {
  return ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

export function isCloudflareEdge(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const a = plain(ip);
  const v = isIP(a);
  return v === 4 ? cloudflare.check(a, "ipv4") : v === 6 ? cloudflare.check(a, "ipv6") : false;
}

/**
 * The caller's address, for rate limits only (never logged or stored): the
 * Cloudflare visitor address when the request came through Cloudflare,
 * otherwise the address the proxy saw. A forged header from anywhere else is
 * ignored, so rotating it can't dodge a limit.
 */
export function clientAddress(req: Pick<Request, "ip" | "headers">): string {
  const ip = req.ip ? plain(req.ip) : "unknown";
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && isIP(cf.trim()) && isCloudflareEdge(ip)) return plain(cf.trim());
  return ip;
}
