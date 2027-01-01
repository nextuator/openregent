/* SSRF guard for every server-side fetch of a URL that came from a visitor or a scraped page.
   The address is checked where the connection is made (the socket's own DNS lookup), so a name that resolves to a
   private address, or changes its answer between check and use, is refused. Bodies are cut at a byte limit. */

import { lookup as dnsLookup } from "dns";
import http from "http";
import https from "https";
import { BlockList, isIP, type LookupFunction } from "net";
import { pipeline, type Readable } from "stream";
import { createBrotliDecompress, createGunzip, createInflate } from "zlib";

const PRIVATE_NAME = /^(localhost|.*\.(localhost|local|internal|home\.arpa|lan|intranet))$/i;

/* IANA special-purpose ranges. IPv6: only global unicast (2000::/3) is allowed, minus the ranges below, so loopback,
   ULA, link-local, multicast, IPv4-mapped and NAT64 addresses are all refused. */
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) blocked.addSubnet(net, bits, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, "ipv4");
  if (v === 6) return globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
  return false;
}

export function isPublicHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (u.username || u.password) return false;
    if (u.port && !["80", "443"].includes(u.port)) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (isIP(host)) return isPublicAddress(host);
    return host.includes(".") && !PRIVATE_NAME.test(host);
  } catch {
    return false;
  }
}

/** DNS lookup for sockets: fails when any answer is not a public address. */
export const publicLookup: LookupFunction = (host, opts, cb) => {
  dnsLookup(host, { ...opts, all: true }, (err, found) => {
    if (err) return cb(err, "", 4);
    if (!found.length || found.some((a) => !isPublicAddress(a.address))) return cb(new Error("Blocked non-public address"), "", 4);
    if (opts.all) return cb(null, found);
    cb(null, found[0].address, found[0].family);
  });
};

export type SafeFetchOptions = {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Largest decoded body. Above it the call fails, or the body is cut when `truncate` is set. */
  maxBytes?: number;
  truncate?: boolean;
};

async function once(url: string, o: SafeFetchOptions, signal: AbortSignal): Promise<Response> {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).get(
      url,
      { lookup: publicLookup, signal, agent: false, headers: { "accept-encoding": "gzip, deflate, br", ...o.headers } },
      resolve,
    );
    req.on("error", reject);
  });
  const headers = new Headers();
  for (const k of ["content-type", "location"]) if (typeof res.headers[k] === "string") headers.set(k, res.headers[k]);
  const status = res.statusCode ?? 502;
  if (status < 200 || status > 299 || status === 204 || status === 205) {
    res.destroy();
    return new Response(null, { status: status < 200 ? 502 : status, headers });
  }
  const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
  const unzip = /gzip/.test(enc) ? createGunzip() : enc === "br" ? createBrotliDecompress() : enc === "deflate" ? createInflate() : null;
  const body: Readable = unzip ? pipeline(res, unzip, () => {}) : res;
  const max = o.maxBytes ?? 2 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const c of body as AsyncIterable<Buffer>) {
      size += c.length;
      chunks.push(c);
      if (size > max) {
        if (!o.truncate) throw new Error("Response too large");
        break;
      }
    }
  } finally {
    res.destroy();
  }
  return new Response(new Uint8Array(Buffer.concat(chunks).subarray(0, max)), { status, headers });
}

/** GET that refuses private targets, including after redirects (followed by hand, max 4). One time limit for all hops. */
export async function safeFetch(url: string, o: SafeFetchOptions = {}): Promise<Response> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? 5000);
  for (let hop = 0; ; hop++) {
    if (!isPublicHttpUrl(url)) throw new Error("Blocked non-public URL");
    const res = await once(url, o, signal);
    const next = res.headers.get("location");
    if (res.status < 300 || res.status > 399 || !next || hop === 4) return res;
    url = new URL(next, url).toString();
  }
}
