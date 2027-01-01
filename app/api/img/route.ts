import sharp from "sharp";
import { localRate } from "@/lib/guard";
import { MAX_PIXELS } from "@/lib/images";
import { safeFetch } from "@/lib/net";

export const runtime = "nodejs";
export const maxDuration = 300;

const FORMATS = ["jpeg", "png", "webp", "gif", "avif", "heif"];
/** next.config.ts sets no policy for this route, so every answer carries its own. */
const CLOSED = { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" };
const fail = (text: string, status: number) => new Response(text, { status, headers: { "Cache-Control": "no-store", ...CLOSED } });

/* Same-origin image proxy so the post/slide PNG export can read pixels. Public URLs only (SSRF guard), images only, resized. */
export async function GET(req: Request) {
  const u = new URL(req.url).searchParams.get("u") ?? "";
  if (u.length > 2048) return fail("Bad address", 400);
  if (!localRate(req, 300, 60_000)) return fail("Too many images", 429);
  try {
    const r = await safeFetch(u, { timeoutMs: 8000, maxBytes: 12 * 1024 * 1024, headers: { "user-agent": "Mozilla/5.0 (compatible; GlowupImage/1.0)" } });
    const type = r.headers.get("content-type") ?? "";
    if (!r.ok || !type.startsWith("image/")) return fail("Not an image", 400);
    const buf = Buffer.from(await r.arrayBuffer());
    if (type.includes("svg")) return new Response(buf, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400", ...CLOSED } });
    const { hasAlpha, format } = await sharp(buf, { limitInputPixels: MAX_PIXELS }).metadata();
    if (!FORMATS.includes(format)) return fail("Not an image", 400);
    const img = sharp(buf, { animated: false, limitInputPixels: MAX_PIXELS }).rotate().resize({ width: 1600, withoutEnlargement: true });
    // Keep transparency (logos) as WebP; photos as JPEG.
    const out = hasAlpha ? await img.webp({ quality: 85 }).toBuffer() : await img.jpeg({ quality: 82 }).toBuffer();
    return new Response(new Uint8Array(out), {
      headers: { "Content-Type": hasAlpha ? "image/webp" : "image/jpeg", "Cache-Control": "public, max-age=86400, s-maxage=604800", ...CLOSED },
    });
  } catch {
    return fail("Could not load image", 502);
  }
}
