import { z } from "zod";
import { direction } from "@/lib/direction";
import { budget, checkDemoKey, guardResponse, readJson, staleRun } from "@/lib/guard";
import { llmErrorResponse } from "@/lib/llm";
import { checkTicket, issueTicket } from "@/lib/sign";
import { TicketSchema, type Audit, type Content } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 300;

// The shapes of audit and content are not repeated here: the ticket proves they are exactly what the server sent.
const Body = z.strictObject({
  ticket: TicketSchema,
  audit: z.custom<Audit>((v) => !!v && typeof v === "object"),
  content: z.custom<Content>((v) => !!v && typeof v === "object"),
  viewport: z.string().startsWith("data:image/jpeg;base64,"),
});

export async function POST(req: Request) {
  try {
    checkDemoKey(req);
    const b = await readJson(req, Body, 4_500_000);
    if (!checkTicket(b.ticket, { audit: b.audit, content: b.content, viewport: b.viewport })) throw staleRun();
    await budget(req, "llm");
    const d = await direction(b.audit, b.content, b.viewport.slice(b.viewport.indexOf(",") + 1));
    return Response.json({ direction: d, ticket: issueTicket(b.ticket, { direction: d }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return guardResponse(e) ?? llmErrorResponse(e);
  }
}
