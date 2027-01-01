import { assembleDocument } from "@/lib/assemble";
import { z } from "zod";
import { checkDemoKey, claimRun, guardResponse, readJson, staleRun } from "@/lib/guard";
import { LlmError, LlmUnavailableError, llmErrorResponse, provider } from "@/lib/llm";
import { logEvent, reason } from "@/lib/log";
import { notify } from "@/lib/notify";
import { page, type PageEvent } from "@/lib/page";
import { parseStats } from "@/lib/concept";
import { hgetallToObject, redis } from "@/lib/store";
import { checkTicket, publishKey } from "@/lib/sign";
import { applyTargets, DirectionSchema, TargetsSchema, TicketSchema, type Content, type Direction, type TokensResult } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.strictObject({
  ticket: TicketSchema,
  tokens: z.custom<TokensResult>((v) => !!v && typeof v === "object"),
  direction: DirectionSchema,
  content: z.custom<Content>((v) => !!v && typeof v === "object"),
  targets: TargetsSchema.optional(),
  /** A first run joins the blind vote; a regeneration doesn't. */
  vote: z.boolean().default(false),
});

/* POST {ticket, tokens, direction, content} → NDJSON: delta… (streamed when provider = api), status?, final. */
export async function POST(req: Request) {
  let body: z.infer<typeof Body>;
  let refund: () => Promise<void>;
  try {
    checkDemoKey(req);
    provider();
    body = await readJson(req, Body, 1_000_000);
    if (!checkTicket(body.ticket, { tokens: body.tokens, direction: body.direction, content: body.content })) throw staleRun();
    refund = await claimRun(req, body.vote ? new URL(body.ticket.siteUrl).hostname : null);
  } catch (e) {
    return guardResponse(e) ?? llmErrorResponse(e);
  }
  const { tokens, content } = body;
  const { runId, siteUrl } = body.ticket;
  const direction = applyTargets(body.direction, body.targets);
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      // The visitor may close the tab mid-run: never write to a closed stream.
      const send = (e: PageEvent) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
        } catch {
          closed = true;
        }
      };
      let billed = false;
      try {
        const stats = parseStats(hgetallToObject(await redis<string[]>(["HGETALL", "bandit"]).catch(() => [] as string[])));
        for await (const ev of page(tokens, direction, content, siteUrl, stats)) {
          if (ev.type !== "final") {
            if (ev.type === "status" && ev.billed) billed = true;
            send(ev);
            continue;
          }
          const saved = body.vote && !!runId && (await saveForVote(runId, direction, content, tokens, ev.css, ev.body));
          send(saved ? { ...ev, publishKey: publishKey(runId) } : ev);
        }
      } catch (e) {
        if (!billed && !(e instanceof LlmError && e.code === "refusal")) await refund();
        if (e instanceof LlmError || e instanceof LlmUnavailableError) {
          send({ type: "error", code: e.code, message: e.message });
        } else {
          logEvent("page_failed", { reason: reason(e) }, "error");
          void notify("server_error", `page failed: ${e instanceof Error ? e.message.slice(0, 160) : "unknown"}`);
          send({ type: "error", code: "server", message: "The redesign didn't finish. Try again, or vote on existing glow-ups." });
        }
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Every finished glow-up joins the blind vote. Server-generated only. */
async function saveForVote(runId: string, d: Direction, c: Content, t: TokensResult, css: string, body: string): Promise<boolean> {
  try {
    const cap = await redis<string | null>(["GET", `cap:${runId}`]);
    if (!cap) return false;
    const { host } = JSON.parse(cap) as { host: string };
    const html = assembleDocument({ lang: c.lang?.split("-")[0] || "en", brand: d.brand.name, tokensCss: t.css, fontsHref: t.fontsHref, css, body });
    await redis(["SET", `run:${runId}`, JSON.stringify({ host, brand: d.brand.name, html, concept: d.concept, at: Date.now() }), "EX", 30 * 86400]);
    await redis(["LPUSH", "runs", runId]);
    await redis(["LTRIM", "runs", 0, 499]);
    return true;
  } catch (e) {
    logEvent("vote_save_failed", { reason: reason(e) }, "warn");
    return false;
  }
}
