import { z } from "zod";
import { budget, checkDemoKey, guardResponse, readJson, staleRun } from "@/lib/guard";
import { llmErrorResponse } from "@/lib/llm";
import { savedRun, SlugSchema } from "@/lib/saved";
import { checkTicket, issueTicket } from "@/lib/sign";
import { tokens } from "@/lib/tokens";
import { applyTargets, DirectionSchema, TargetsSchema, TicketSchema, type Audit, type Content, type Direction } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 300;

const Live = z.strictObject({
  ticket: TicketSchema,
  direction: DirectionSchema,
  audit: z.custom<Audit>((v) => !!v && typeof v === "object"),
  targets: TargetsSchema.optional(),
});
const Saved = z.strictObject({ slug: SlugSchema, targets: TargetsSchema.optional() });

export async function POST(req: Request) {
  try {
    checkDemoKey(req);
    const b = await readJson(req, z.union([Saved, Live]), 1_000_000);
    let from: { direction: Direction; audit: Audit };
    let ticket;
    if ("slug" in b) {
      const s = await savedRun<{ direction: Direction; audit: Audit; content: Content; meta: { finalUrl: string } }>(b.slug);
      if (!s) throw staleRun();
      from = s;
      ticket = issueTicket({ runId: "", siteUrl: s.meta.finalUrl }, { direction: s.direction, content: s.content });
    } else {
      if (!checkTicket(b.ticket, { direction: b.direction, audit: b.audit })) throw staleRun();
      from = b;
      ticket = b.ticket;
    }
    await budget(req, "llm");
    const t = await tokens(applyTargets(from.direction, b.targets), from.audit);
    return Response.json({ tokens: t, ticket: issueTicket(ticket, { tokens: t }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return guardResponse(e) ?? llmErrorResponse(e);
  }
}
