import { z } from "zod";
import { logEvent } from "./log";
import { notify } from "./notify";
import { mac, safeEqual } from "./sign";
import { hasRedis, redis } from "./store";

/* Request guards: body size and schema, foreign sites, the optional DEMO_KEY header, and the budgets for paid work.
   Every budget is counted before the work (INCR, then compare), so parallel requests can't slip past, and when the
   store fails, paid work is refused. The hard spend limit remains the Anthropic Console workspace limit. */

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name] || NaN);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export const IP_LIMIT = envInt("RUNS_PER_IP_PER_DAY", 3);
export const SITE_LIMIT = envInt("RUNS_PER_SITE", 3);
/** All visitors together: redesigns per day (the circuit breaker for the bill). */
export const DAY_LIMIT = envInt("RUNS_PER_DAY", 300);

type Code = "demo_key" | "rate_limited" | "site_limit" | "bad_request" | "too_large" | "unsupported_type" | "cross_site" | "stale_run" | "unavailable";

export class GuardError extends Error {
  constructor(public code: Code, message: string, public status: number) {
    super(message);
  }
}

/* ---------- requests ---------- */

/** Reads a JSON body: own site only, JSON only, cut off at maxBytes while reading, checked against the schema. */
export async function readJson<S extends z.ZodType>(req: Request, schema: S, maxBytes: number): Promise<z.infer<S>> {
  if (req.headers.get("sec-fetch-site") === "cross-site") throw new GuardError("cross_site", "This request came from another website.", 403);
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) throw new GuardError("unsupported_type", "Send JSON.", 415);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of (req.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > maxBytes) throw new GuardError("too_large", "That request is too large.", 413);
    chunks.push(c);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new GuardError("bad_request", "That request isn't valid JSON.", 400);
  }
  const r = schema.safeParse(json);
  if (!r.success) {
    const at = r.error.issues[0]?.path.join(".") || "body";
    throw new GuardError("bad_request", `Missing or invalid: ${at.slice(0, 80)}`, 400);
  }
  return r.data;
}

export const staleRun = () => new GuardError("stale_run", "This glow-up is out of date. Start it again from the address.", 409);

/** First address of X-Forwarded-For. Vercel overwrites the header at its edge; another host must do the same. */
export function ipOf(req: Request): string {
  return (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("x-real-ip") || "local";
}

export function checkDemoKey(req: Request) {
  const key = process.env.DEMO_KEY;
  if (key && !safeEqual(req.headers.get("x-demo-key") ?? "", key)) {
    throw new GuardError("demo_key", "This deployment needs a demo key for live glow-ups.", 401);
  }
}

/* ---------- budgets ---------- */

const day = () => new Date().toISOString().slice(0, 10);
/** Keyed hash that changes daily: counts a visitor without storing the address. */
const visitor = (req: Request) => mac("visitor", [ipOf(req), day()]).slice(0, 22);
const ipKey = (req: Request) => `ip:${visitor(req)}`;
export const siteKey = (host: string) => `site:${host.replace(/^www\./, "").toLowerCase()}`;

const ipFull = () => new GuardError("rate_limited", `You've used your ${IP_LIMIT} live glow-ups for today. The vote is always open.`, 429);
const siteFull = () => new GuardError("site_limit", `This website already has ${SITE_LIMIT} glow-ups. Pick another site, or vote on the existing ones.`, 409);

const paused = () => new GuardError("unavailable", "Live glow-ups are paused right now. Try again in a few minutes.", 503);

/** Counts first, then compares. A store failure refuses the work. */
async function count(key: string, max: number, ttl: number | null, refuse: () => GuardError) {
  let n: number;
  try {
    n = await redis<number>(["INCR", key]);
    if (n === 1 && ttl) await redis(["EXPIRE", key, ttl]);
  } catch {
    throw paused();
  }
  if (n > max) throw refuse();
}

/** Everybody's budget for one day. Never refunded: failed runs cost money too. */
const countForAll = (name: string, max: number) =>
  count(`${name}:${day()}`, max, 2 * 86400, () => {
    void notify("day_limit", `Today's limit for everybody is used up (${name}: ${max}). RUNS_PER_DAY raises it.`, "high");
    return new GuardError("rate_limited", "Today's glow-ups are all used. The vote is always open.", 429);
  });

/** Attempts per redesign, failed ones included: each costs a capture or a model call. */
const PAID = { capture: 4, llm: 8 };
const KINDS = {
  capture: () => IP_LIMIT * PAID.capture,
  llm: () => IP_LIMIT * PAID.llm,
  publish: () => 10,
  vote: () => 400,
};

export async function budget(req: Request, kind: keyof typeof KINDS) {
  const paid = kind === "capture" || kind === "llm";
  // Without a store every server on Vercel would count for itself.
  if (paid && process.env.VERCEL && !hasRedis()) throw paused();
  await count(`${kind}:${visitor(req)}`, KINDS[kind](), 2 * 86400, () => {
    logEvent("limit_reached", { kind });
    return paid ? ipFull() : new GuardError("rate_limited", "That's enough for today. Come back tomorrow.", 429);
  });
  if (paid) await countForAll(`all-${kind}`, DAY_LIMIT * PAID[kind]);
}

/** Stops one visitor from filling the tally of one pair. Generous, because a whole room can share one address. */
export async function voteBudget(req: Request, pair: string) {
  await budget(req, "vote");
  await count(`vote:${visitor(req)}:${pair}`, 20, 2 * 86400, () => new GuardError("rate_limited", "You've voted on this pair.", 429));
}

/** Takes one redesign from the visitor's, the site's and everybody's budget. Returns the refund for a run that failed before it cost anything. */
export async function claimRun(req: Request, host: string | null): Promise<() => Promise<void>> {
  await budget(req, "llm");
  const taken: string[] = [];
  const refund = async () => {
    for (const k of taken.splice(0)) await redis(["DECR", k]).catch(() => 0);
  };
  const take = async (key: string, max: number, ttl: number | null, refuse: () => GuardError) => {
    taken.push(key);
    await count(key, max, ttl, refuse);
  };
  try {
    await take(ipKey(req), IP_LIMIT, 2 * 86400, ipFull);
    if (host) await take(siteKey(host), SITE_LIMIT, null, siteFull);
  } catch (e) {
    await refund();
    throw e;
  }
  await countForAll("all", DAY_LIMIT).catch(async (e) => {
    await refund();
    throw e;
  });
  return refund;
}

export async function limits(req: Request, host?: string): Promise<{ ipUsed: number; ipLimit: number; siteUsed: number | null; siteLimit: number }> {
  const [ipUsed, siteUsed] = await Promise.all([
    redis<string | null>(["GET", ipKey(req)]).then(Number).catch(() => 0),
    host ? redis<string | null>(["GET", siteKey(host)]).then(Number).catch(() => 0) : Promise.resolve(null),
  ]);
  return { ipUsed: Math.min(ipUsed || 0, IP_LIMIT), ipLimit: IP_LIMIT, siteUsed: siteUsed ?? null, siteLimit: SITE_LIMIT };
}

/** Call before the capture (in /api/analyze). claimRun() counts for real when the redesign starts. */
export async function checkRunCap(req: Request, host: string) {
  const l = await limits(req, host);
  if ((l.siteUsed ?? 0) >= SITE_LIMIT) throw siteFull();
  if (l.ipUsed >= IP_LIMIT) {
    void notify("soft_cap", `A visitor used all ${IP_LIMIT} live glow-ups for today.`);
    throw ipFull();
  }
  await budget(req, "capture");
}

/** Per-instance limit for cheap but heavy work (the image proxy): no store round trip per image. */
const windows = new Map<string, { n: number; until: number }>();
export function localRate(req: Request, max: number, ms: number): boolean {
  const now = Date.now();
  if (windows.size > 5000) for (const [k, w] of windows) if (w.until < now) windows.delete(k);
  const k = visitor(req);
  const w = windows.get(k);
  if (!w || w.until < now) {
    windows.set(k, { n: 1, until: now + ms });
    return true;
  }
  return ++w.n <= max;
}

export function guardResponse(e: unknown): Response | null {
  if (e instanceof GuardError) {
    if (e.status !== 429) logEvent("request_refused", { code: e.code });
    return Response.json({ error: { code: e.code, message: e.message } }, { status: e.status, headers: { "Cache-Control": "no-store" } });
  }
  return null;
}
