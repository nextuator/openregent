import { readFile } from "fs/promises";
import path from "path";
import { z } from "zod";

/* Pre-run glow-ups in public/runs, read on the server. */

export const SlugSchema = z.string().regex(/^[a-z0-9-]{1,80}$/);

export async function savedRun<T>(slug: string): Promise<T | null> {
  if (!SlugSchema.safeParse(slug).success) return null;
  try {
    return JSON.parse(await readFile(path.join(process.cwd(), "public/runs", slug, "run.json"), "utf8")) as T;
  } catch {
    return null;
  }
}
