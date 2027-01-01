/* The server keeps no run state: the browser carries each step's result to the next step. This module makes sure that
   what comes back is what the server produced: a ticket holds a hash per result and is signed (HMAC-SHA256). */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "crypto";
import type { Ticket, TicketPart } from "./types";

const MAX_AGE_S = 7 * 86400;

let cached: Buffer | null = null;
function key(): Buffer {
  // Derived from a secret every live deployment already has, so there is no new one to manage.
  const secret = process.env.GAFFA_API_KEY || process.env.ANTHROPIC_API_KEY;
  return (cached ??= secret ? Buffer.from(hkdfSync("sha256", secret, "glowup", "state-v1", 32)) : randomBytes(32));
}

const now = () => Math.floor(Date.now() / 1000);
export const mac = (kind: string, value: unknown) => createHmac("sha256", key()).update(JSON.stringify([kind, value])).digest("base64url");

export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

const digest = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("base64url");

type Parts = Partial<Record<TicketPart, unknown>>;

export function issueTicket(base: { runId: string; siteUrl: string; parts?: Ticket["parts"] }, add: Parts): Ticket {
  const parts = { ...base.parts };
  for (const [k, v] of Object.entries(add)) parts[k as TicketPart] = digest(v);
  const t = { runId: base.runId, siteUrl: base.siteUrl, parts, exp: now() + MAX_AGE_S };
  return { ...t, sig: mac("ticket", [t.runId, t.siteUrl, Object.entries(parts).sort(), t.exp]) };
}

/** True when the ticket is ours, not expired, and every given result is the one it was issued for. */
export function checkTicket(t: Ticket, given: Parts): boolean {
  if (t.exp < now() || !safeEqual(t.sig, mac("ticket", [t.runId, t.siteUrl, Object.entries(t.parts).sort(), t.exp]))) return false;
  return Object.entries(given).every(([k, v]) => !!t.parts[k as TicketPart] && t.parts[k as TicketPart] === digest(v));
}

/** Only the browser that made a run gets this key, so knowing a run's id (they are public in the vote) can't publish it. */
export const publishKey = (runId: string) => mac("publish", runId);
