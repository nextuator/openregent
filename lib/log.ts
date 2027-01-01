/* One JSON object per line, values cut short: text from a visited site can't forge log lines or fill the log.
   Never pass prompts, keys, bodies, addresses or full URLs. */
export function logEvent(event: string, fields: Record<string, string | number | null | undefined> = {}, level: "log" | "warn" | "error" = "log") {
  const cut = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 200) : v]));
  console[level](JSON.stringify({ event, ...cut }));
}

export const reason = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : "unknown");
