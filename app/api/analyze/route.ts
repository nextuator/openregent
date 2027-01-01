import { audit } from "@/lib/audit";
import { randomUUID } from "crypto";
import sharp from "sharp";
import { capture, CaptureError, normalizeUrl } from "@/lib/gaffa";
import { z } from "zod";
import { checkDemoKey, checkRunCap, guardResponse, readJson } from "@/lib/guard";
import { logEvent, reason } from "@/lib/log";
import { notify } from "@/lib/notify";
import { redis } from "@/lib/store";
import { issueTicket } from "@/lib/sign";
import type { AnalyzeEvent } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.strictObject({ url: z.string().min(1).max(2048) });

/* POST {url} → NDJSON stream: "captured" (meta + screenshots), then "audit" (audit + content). */
export async function POST(req: Request) {
  let url: string;
  try {
    checkDemoKey(req);
    const { url: rawUrl } = await readJson(req, Body, 10_000);
    try {
      url = normalizeUrl(rawUrl);
    } catch {
      return Response.json({ error: { code: "bad_request", message: "That doesn't look like a website address." } }, { status: 400 });
    }
    await checkRunCap(req, new URL(url).hostname);
  } catch (e) {
    const r = guardResponse(e);
    if (r) return r;
    throw e;
  }
  const runId = randomUUID();

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      // The visitor may close the tab mid-run: never write to a closed stream.
      const send = (e: AnalyzeEvent) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
        } catch {
          closed = true;
        }
      };
      try {
        const cap = await capture(url, (attempt) => send({ type: "queued", attempt }));
        logEvent("captured", { host: new URL(cap.finalUrl).hostname, ms: cap.ms, credits: cap.credits });
        const viewport = `data:image/jpeg;base64,${cap.viewportJpeg.toString("base64")}`;
        // Keep the original's first viewport for the blind vote (30 days).
        const voteFull = await sharp(cap.fullJpeg).resize({ width: 960 }).jpeg({ quality: 60, mozjpeg: true }).toBuffer();
        await redis([
          "SET",
          `cap:${runId}`,
          JSON.stringify({ host: new URL(cap.finalUrl).hostname, viewport, full: `data:image/jpeg;base64,${voteFull.toString("base64")}` }),
          "EX",
          30 * 86400,
        ]).catch(() => 0);
        send({
          type: "captured",
          runId,
          meta: { url: cap.url, finalUrl: cap.finalUrl, pageHeight: cap.pageHeight, ms: cap.ms, credits: cap.credits },
          viewport,
          full: `data:image/jpeg;base64,${cap.fullJpeg.toString("base64")}`,
        });
        const t0 = Date.now();
        const result = await audit({ html: cap.html, finalUrl: cap.finalUrl, markdown: cap.markdown, pageHeight: cap.pageHeight });
        logEvent("audited", { ms: Date.now() - t0 });
        const ticket = issueTicket({ runId, siteUrl: cap.finalUrl }, { audit: result.audit, content: result.content, viewport });
        send({ type: "audit", ...result, ticket });
      } catch (e) {
        if (e instanceof CaptureError && e.message === "busy") {
          send({ type: "error", code: "busy", message: "busy" });
        } else if (e instanceof CaptureError) {
          logEvent("capture_failed", { reason: e.message, detail: e.detail }, "warn");
          if (/credit|quota|limit|payment|unauthori|api key/i.test(`${e.message} ${e.detail}`)) {
            void notify("gaffa_error", "Gaffa refused: credits, quota or key. The log has the detail.", "high");
          }
          send({ type: "error", code: "capture", message: "Couldn't open that site. Check the address, or vote on existing glow-ups." });
        } else {
          logEvent("analyze_failed", { reason: reason(e) }, "error");
          void notify("server_error", "analyze failed. The log has the reason.");
          send({ type: "error", code: "server", message: "Something went wrong while measuring the site. Try again, or vote on existing glow-ups." });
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

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}
