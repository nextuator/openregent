import { randomBytes } from "crypto";
import { z } from "zod";
import { budget, guardResponse, GuardError, readJson } from "@/lib/guard";
import { llmErrorResponse } from "@/lib/llm";
import { savedRun, SlugSchema } from "@/lib/saved";
import { publishKey, safeEqual } from "@/lib/sign";
import { hasRedis, redis } from "@/lib/store";

export const runtime = "nodejs";
export const maxDuration = 300;

/* One-click hosting of a paid glow-up at a private, unguessable, noindex link. Only server-generated pages
   (a live run stored under its runId, or a saved run) can be published, never HTML sent by a browser.
   Run ids are visible in the blind vote, so a live run also needs the key its maker got with the finished page. */

const Body = z.union([z.strictObject({ slug: SlugSchema }), z.strictObject({ runId: z.string().regex(/^[0-9a-f-]{36}$/), key: z.string().max(64) })]);

export async function GET() {
  return Response.json({ available: hasRedis() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  try {
    if (!hasRedis()) throw new GuardError("unavailable", "Hosting is not set up yet.", 503);
    const body = await readJson(req, Body, 1000);
    await budget(req, "publish");
    let html: string | null = null;
    if ("slug" in body) html = (await savedRun<{ html: string }>(body.slug))?.html ?? null;
    else if (safeEqual(body.key, publishKey(body.runId))) {
      const run = await redis<string | null>(["GET", `run:${body.runId}`]);
      html = run ? (JSON.parse(run) as { html: string }).html : null;
    }
    if (!html) return Response.json({ error: { code: "not_found", message: "This glow-up can't be published." } }, { status: 404 });
    const id = randomBytes(16).toString("base64url");
    await redis(["SET", `pub:${id}`, html, "EX", 90 * 86400]);
    return Response.json({ url: `/p/${id}` }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return guardResponse(e) ?? llmErrorResponse(e);
  }
}
