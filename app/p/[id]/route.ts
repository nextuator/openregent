import { proxyImages } from "@/lib/assemble";
import { redis } from "@/lib/store";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Serves a published glow-up: private link, noindex, no scripts, concept banner kept. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const none = { headers: { "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'" }, status: 404 };
  if (!/^[A-Za-z0-9_-]{8,24}$/.test(id)) return new Response("Not found", none);
  const html = await redis<string | null>(["GET", `pub:${id}`]).catch(() => null);
  if (!html) return new Response("This link has expired or doesn't exist.", none);
  return new Response(proxyImages(html), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation",
      "Cache-Control": "private, max-age=300",
    },
  });
}
