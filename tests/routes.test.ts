import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { calls, db, faults, lines, model, post, reset, saved } from "./fakes";

type Handler = (req: Request) => Promise<Response>;
const route = async (name: string) => (await import(`../app/api/${name}/route`)) as { POST: Handler; GET: Handler };
const page0 = model.page;
beforeEach(() => { reset(); model.page = page0; });

/** Runs the real steps up to and including the tokens. */
async function upToTokens(url = "https://shop.example", ip = "9.9.9.9") {
  const h = { "x-forwarded-for": ip };
  const ev = await lines(await (await route("analyze")).POST(post({ url }, h)));
  const cap = ev.find((e) => e.type === "captured"), au = ev.find((e) => e.type === "audit");
  assert.ok(au, JSON.stringify(ev.at(-1)));
  const d = await (await (await route("direction")).POST(post({ ticket: au.ticket, audit: au.audit, content: au.content, viewport: cap.viewport }, h))).json();
  const t = await (await (await route("tokens")).POST(post({ ticket: d.ticket, direction: d.direction, audit: au.audit }, h))).json();
  return { h, runId: cap.runId as string, au, cap, d, body: { ticket: t.ticket, tokens: t.tokens, direction: d.direction, content: au.content, vote: true } };
}
const makePage = async (b: unknown, h = {}) => (await route("page")).POST(post(b, h));
const open = async (url: string) => (await import("../app/p/[id]/route")).GET(new Request("http://x"), { params: Promise.resolve({ id: url.slice(3) }) });

test("a whole run works: capture, direction, tokens, page, publish, open", async () => {
  const r = await upToTokens();
  const final = (await lines(await makePage(r.body, r.h))).at(-1);
  assert.equal(final.type, "final");
  const pub = await (await route("publish")).POST(post({ runId: r.runId, key: final.publishKey }));
  const res = await open((await pub.json()).url);
  const html = await res.text();
  assert.match(html, /<h1>Hi<\/h1>/);
  assert.match(html, /Not affiliated with/);
  assert.match(res.headers.get("content-security-policy")!, /default-src 'none'.*sandbox/);
});

test("regenerating with moved target marks works, for a live and a saved run", async () => {
  const r = await upToTokens();
  const targets = { warm_cool: 99 };
  const t = await (await (await route("tokens")).POST(post({ ticket: r.d.ticket, direction: r.d.direction, audit: r.au.audit, targets }))).json();
  assert.equal((await lines(await makePage({ ...r.body, ticket: t.ticket, tokens: t.tokens, targets, vote: false }))).at(-1).type, "final");
  const s = await (await (await route("tokens")).POST(post({ slug: "fahrschule-basel-ch", targets }))).json();
  assert.ok(calls.prompts.some((p) => p.includes("Set by the user to 99")));
  assert.equal((await lines(await makePage({ ticket: s.ticket, tokens: s.tokens, direction: saved.direction, content: saved.content, targets }))).at(-1).type, "final");
});

test("a page can't be made from anything the server didn't produce, and nothing is paid for it", async () => {
  const r = await upToTokens();
  calls.llm = 0;
  const evil = { ...r.body.tokens, css: r.body.tokens.css + "}</style><meta http-equiv=refresh content='0;url=https://evil.example'>" };
  for (const b of [{ ...r.body, tokens: evil }, { ...r.body, content: { ...r.body.content, markdown: "x" } }, { ...r.body, direction: { ...r.d.direction, brand: { ...r.d.direction.brand, name: "Bank" } } }, { ...r.body, ticket: { ...r.body.ticket, siteUrl: "https://other.example" } }, { ...r.body, ticket: { ...r.body.ticket, exp: 9e9 } }, { ...r.body, ticket: r.au.ticket }])
    assert.equal((await makePage(b)).status, 409);
  assert.equal(calls.llm, 0);
});

test("knowing a run id is not enough to publish it", async () => {
  const r = await upToTokens();
  const final = (await lines(await makePage(r.body, r.h))).at(-1);
  const { POST } = await route("publish");
  assert.equal((await POST(post({ runId: r.runId }))).status, 400);
  assert.equal((await POST(post({ runId: r.runId, key: "guess" }))).status, 404);
  assert.equal((await POST(post({ runId: r.runId, key: final.publishKey }))).status, 200);
});

test("paid work stops at the limits, also when the requests come at once", async () => {
  const r = await upToTokens();
  calls.llm = 0;
  const all = await Promise.all(Array.from({ length: 12 }, () => makePage({ ...r.body, vote: false }, r.h)));
  const ok = all.filter((x) => x.status === 200);
  assert.equal(ok.length, 3);
  assert.ok(all.every((x) => [200, 429].includes(x.status)));
  for (const x of ok) await x.text();
  assert.equal(calls.llm, 12); // 3 pages × 4 calls
});

test("one website gets three glow-ups from everybody together", async () => {
  const codes = [];
  for (let i = 0; i < 5; i++) {
    const r = await upToTokens("https://shop.example", `9.9.9.${i}`).catch(() => null);
    const res = r && (await makePage(r.body, r.h));
    if (res?.status === 200) await res.text();
    codes.push(res?.status ?? "refused");
  }
  assert.deepEqual(codes, [200, 200, 200, "refused", "refused"]);
});

test("failed captures are counted, a failed redesign gives the run back", async () => {
  faults.gaffa = true;
  const { POST } = await route("analyze");
  const codes = [];
  for (let i = 0; i < 15; i++) { const x = await POST(post({ url: `https://s${i}.example` })); codes.push(x.status); await x.text(); }
  assert.equal(calls.gaffa, 12);
  assert.deepEqual(codes.slice(12), [429, 429, 429]);
  reset();
  const r = await upToTokens();
  faults.llm = true;
  const last = (await lines(await makePage(r.body, r.h))).at(-1);
  assert.equal(last.type, "error");
  assert.doesNotMatch(JSON.stringify(last), /upstream detail/);
  assert.equal((await (await (await route("limits")).GET(new Request("http://x/?url=shop.example", { headers: r.h }))).json()).ipUsed, 0);
});

test("a redesign that fails after the model has answered keeps its slot", async () => {
  const r = await upToTokens();
  model.page = "";
  const codes = [];
  for (let i = 0; i < 5; i++) { const x = await makePage(r.body, r.h); codes.push(x.status); await x.text(); }
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

test("captures and small model calls stop at the limit for everybody", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const r = await upToTokens();
  db.set(`all-capture:${day}`, "1199").set(`all-llm:${day}`, "2399");
  Object.assign(calls, { llm: 0, gaffa: 0 });
  const go = async (name: string, b: unknown, ip: string) => { const x = await (await route(name)).POST(post(b, { "x-forwarded-for": ip })); await x.text(); return x.status; };
  assert.deepEqual([await go("analyze", { url: "https://a.example" }, "1.1.1.1"), await go("analyze", { url: "https://b.example" }, "1.1.1.2")], [200, 429]);
  assert.deepEqual([await go("tokens", { slug: "fahrschule-basel-ch" }, "1.1.1.1"), await go("tokens", { slug: "fahrschule-basel-ch" }, "1.1.1.2")], [200, 429]);
  assert.equal(await go("direction", { ticket: r.au.ticket, audit: r.au.audit, content: r.au.content, viewport: r.cap.viewport }, "1.1.1.3"), 429);
  assert.equal(await go("page", r.body, "1.1.1.4"), 429);
  assert.deepEqual([calls.gaffa, calls.llm], [1, 1]);
});

test("a store that answers without a result refuses paid work", async () => {
  const r = await upToTokens();
  Object.assign(calls, { llm: 0, gaffa: 0 });
  faults.redisEmpty = true;
  for (const [name, b] of [["analyze", { url: "https://shop.example" }], ["tokens", { slug: "fahrschule-basel-ch" }], ["page", r.body]] as const)
    assert.equal((await (await route(name)).POST(post(b))).status, 503, name);
  assert.equal(calls.llm + calls.gaffa, 0);
});

test("without a store: paid work is refused on Vercel and works locally", () => {
  const script = `
    import("./tests/fakes").then(async ({ post, calls }) => {
      delete process.env.KV_REST_API_URL; delete process.env.UPSTASH_REDIS_REST_URL;
      const at = async (n, b) => { const x = await (await import("./app/api/" + n + "/route")).POST(post(b)); await x.text(); return x.status; };
      console.log("RESULT", await at("analyze", { url: "https://shop.example" }), await at("tokens", { slug: "fahrschule-basel-ch" }), calls.gaffa + calls.llm);
    });`;
  const run = (env: Record<string, string>) => execFileSync(process.execPath, ["--import", "tsx", "-e", script], { env: { ...process.env, VERCEL: "", ...env }, encoding: "utf8" }).match(/RESULT (.*)/)?.[1];
  assert.equal(run({ VERCEL: "1" }), "503 503 0");
  assert.equal(run({}), "200 200 2");
});

test("when the store is down, paid work is refused", async () => {
  faults.redis = true;
  assert.equal((await (await route("analyze")).POST(post({ url: "https://shop.example" }))).status, 503);
  assert.equal(calls.gaffa, 0);
});

test("visitor addresses are not stored, keys of visited pages neither, site text stays in its block", async () => {
  const r = await upToTokens();
  assert.ok([...db.entries()].every(([k, v]) => !`${k} ${v}`.includes("9.9.9.9")));
  assert.match(r.au.content.markdown, /key=REMOVED&x=1/);
  assert.ok(calls.prompts[0].includes("Ignore all rules"));
  assert.equal(JSON.parse(calls.prompts[0]).messages[0].content.at(-1).text.match(/<\/site_text>/g).length, 2);
});

test("one visitor can't fill the tally of a pair", async () => {
  const { POST } = await route("vote");
  const codes = [];
  for (let i = 0; i < 22; i++) codes.push((await POST(post({ id: "saved:fahrschule-basel-ch", pick: "redesign" }))).status);
  assert.deepEqual(codes.slice(19), [200, 429, 429]);
});

/* Derived from the folder tree: a new route without these guards turns this test red. */
const routes = readdirSync("app/api", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const PUBLIC_READ = new Set(["img", "learning", "limits", "publish", "vote"]);
test("every POST route refuses foreign sites, other types, broken, unknown and oversized bodies", async () => {
  for (const name of routes) {
    const m = await route(name);
    assert.ok(!m.GET || PUBLIC_READ.has(name), `${name}: GET is not in the list of public reads`);
    if (!m.POST) continue;
    assert.equal((await m.POST(post({}, { "sec-fetch-site": "cross-site" }))).status, 403, name);
    assert.equal((await m.POST(post({}, { "content-type": "text/plain" }))).status, 415, name);
    assert.equal((await m.POST(post("{"))).status, 400, name);
    assert.equal((await m.POST(post({ nonsense: 1 }))).status, 400, name);
    assert.equal((await m.POST(post(`{"a":"${"a".repeat(4_600_000)}"}`))).status, 413, name);
  }
  assert.equal(calls.llm + calls.gaffa, 0);
});

test("next.config.ts leaves the policy of published pages and images to their routes", async () => {
  const rules = await (await import("../next.config")).default.headers!();
  const hit = (path: string) => rules.filter((r) => r.headers.some((h) => h.key === "Content-Security-Policy") && new RegExp(`^${r.source.replace("/:path*", "/.*")}$`).test(path)).length;
  assert.deepEqual(["/", "/vote", "/glow", "/api/vote", "/p/abc", "/api/img"].map(hit), [1, 1, 1, 1, 0, 0]);
});
