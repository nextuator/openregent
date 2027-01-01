"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { assembleDocument, splitParts } from "@/lib/assemble";
import type { PageEvent, PageReport } from "@/lib/page";
import { applyTargets, type AnalyzeEvent, type Audit, type CaptureMeta, type Content, type Direction, type Targets, type Ticket, type TokensResult } from "@/lib/types";
import { AuditView } from "./AuditView";
import { BeforeAfter } from "./BeforeAfter";
import { OneSource } from "./OneSource";
import { Pitch } from "./Pitch";
import { Unlock } from "./Unlock";
import { LangSwitcher, useT } from "@/lib/i18n";
import { Stepper, type StepState } from "./Stepper";
import { TargetMarks } from "./TargetMarks";
import { TokensView } from "./TokensView";

export type Run = {
  url: string;
  runId?: string;
  meta?: CaptureMeta;
  viewport?: string;
  full?: string;
  audit?: Audit;
  content?: Content;
  direction?: Direction;
  tokens?: TokensResult;
  html?: string;
  report?: PageReport;
  /** Signed by the server; goes back with each step (lib/sign.ts). */
  ticket?: Ticket;
  /** The direction as the server sent it, and the target marks the visitor moved since. */
  signedDirection?: Direction;
  targets?: Targets;
  publishKey?: string;
};

const TABS = ["ba", "pitch", "social", "marks", "audit", "tokens"] as const;
type Tab = (typeof TABS)[number];

export const STEP_LABELS = [
  "Opening the site in a real browser",
  "Measuring the CSS",
  "Reading the brand",
  "Setting target marks",
  "Building the tokens",
  "Designing the homepage",
  "Applying the tokens to a post and a slide",
];

const GENERIC = "Something went wrong. Try again, or vote on existing glow-ups.";

function demoHeaders(): Record<string, string> {
  try {
    const k = localStorage.getItem("glowup-demo-key");
    return k ? { "x-demo-key": k } : {};
  } catch {
    return {};
  }
}

const cacheKey = (url: string) => `glowup-run:${url.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "")}`;

function saveCache(run: Run) {
  try {
    localStorage.setItem(cacheKey(run.url), JSON.stringify(run));
  } catch {
    try {
      // Too big for localStorage: drop the full-page screenshot and try again.
      localStorage.setItem(cacheKey(run.url), JSON.stringify({ ...run, full: run.viewport }));
    } catch {
      /* ignore */
    }
  }
}

function loadCache(url: string): Run | null {
  try {
    const raw = localStorage.getItem(cacheKey(url));
    return raw ? (JSON.parse(raw) as Run) : null;
  } catch {
    return null;
  }
}

async function readNdjson<T>(res: Response, onEvent: (e: T) => void) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onEvent(JSON.parse(line) as T);
    }
  }
}

class StepError extends Error {}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", ...demoHeaders() }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new StepError(j?.error?.message ?? GENERIC);
  return j as T;
}

export function RunView() {
  const params = useSearchParams();
  const url = params.get("url") ?? "";
  const slug = params.get("run");
  const [run, setRun] = useState<Run>({ url });
  const [steps, setSteps] = useState<StepState[]>(STEP_LABELS.map(() => "pending"));
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>(((t) => (TABS as readonly string[]).includes(t ?? "") ? (t as Tab) : "ba")(params.get("tab")));
  const tr = useT();
  const [streamingHtml, setStreamingHtml] = useState<string>("");
  const [status, setStatus] = useState("");
  const [queued, setQueued] = useState(0);
  const [fromCache, setFromCache] = useState(false);
  const started = useRef(false);
  /** Direction of a saved glow-up as it is on the server. */
  const savedDirection = useRef<Direction | undefined>(undefined);

  const setStep = (i: number, s: StepState) => setSteps((prev) => prev.map((v, j) => (j === i ? s : v)));
  const failActive = () => setSteps((prev) => prev.map((s) => (s === "active" ? "error" : s)));

  /** Steps 5–6: tokens and the streamed homepage, for a given direction. Reused by "regenerate with these target marks". */
  const designPhase = async (direction: Direction, vote: boolean, update: (p: Partial<Run>) => void, current: () => Run) => {
    setStep(4, "active");
    const { signedDirection, targets } = current();
    const { tokens, ticket } = await postJson<{ tokens: TokensResult; ticket: Ticket }>(
      "/api/tokens",
      signedDirection ? { ticket: current().ticket, direction: signedDirection, audit: current().audit, targets } : { slug, targets },
    );
    update({ tokens, ticket });
    setStep(4, "done");

    // 6: homepage (streamed)
    setStep(5, "active");
    const lang = current().content!.lang?.split("-")[0] || "en";
    const doc = (css: string, body: string) =>
      assembleDocument({ lang, brand: direction.brand.name, tokensCss: tokens.css, fontsHref: tokens.fontsHref, css, body });
    const pres = await fetch("/api/page", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...demoHeaders() },
      body: JSON.stringify({ ticket, tokens, direction: signedDirection ?? savedDirection.current, content: current().content!, targets, vote }),
    });
    if (!pres.ok || !pres.body) {
      const j = await pres.json().catch(() => null);
      throw new StepError(j?.error?.message ?? GENERIC);
    }
    let raw = "";
    let last = 0;
    let pageError = "";
    let revising = false;
    await readNdjson<PageEvent>(pres, (e) => {
      if (e.type === "delta") {
        raw += e.text;
        const now = Date.now();
        if (now - last > 800) {
          last = now;
          const p = splitParts(raw);
          // While the revision streams in, keep showing the first version until the new one has real content,
          // so the preview never flashes an empty (often dark) page.
          if (p.body.length > (revising ? 4000 : 800)) {
            revising = false;
            setStreamingHtml(doc(p.css, p.body));
          }
        }
      } else if (e.type === "restart") {
        raw = "";
        revising = true;
      } else if (e.type === "status") {
        const m = e.message;
        setStatus(/^Writing/.test(m) ? tr("st.brief") : /^Designing/.test(m) ? tr("st.first") : /^Critic/.test(m) ? tr("st.critic") : /^Revising/.test(m) ? tr("st.revise") : m);
      }
      else if (e.type === "final") {
        update({ html: doc(e.css, e.body), report: e.report, publishKey: e.publishKey });
        setStreamingHtml("");
        setStatus("");
      } else if (e.type === "error") pageError = e.message;
    });
    if (pageError || !current().html) throw new StepError(pageError || GENERIC);
    setStep(5, "done");
    setStep(6, "done");
  };

  const start = useCallback(async (target: string) => {
    setError("");
    setFromCache(false);
    setStreamingHtml("");
    setSteps(STEP_LABELS.map(() => "pending"));
    let r: Run = { url: target };
    setRun(r);
    const update = (patch: Partial<Run>) => {
      r = { ...r, ...patch };
      setRun(r);
    };

    try {
      // 1–2: capture + audit
      setStep(0, "active");
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...demoHeaders() },
        body: JSON.stringify({ url: target }),
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => null);
        throw new StepError(j?.error?.message ?? "Couldn't open that site. Check the address, or vote on existing glow-ups.");
      }
      let analyzeError = "";
      await readNdjson<AnalyzeEvent>(res, (e) => {
        if (e.type === "queued") {
          setQueued(e.attempt);
        } else if (e.type === "captured") {
          setQueued(0);
          update({ runId: e.runId });
          update({ meta: e.meta, viewport: e.viewport, full: e.full });
          setStep(0, "done");
          setStep(1, "active");
        } else if (e.type === "audit") {
          update({ audit: e.audit, content: e.content, ticket: e.ticket });
          setStep(1, "done");
        } else if (e.type === "error") analyzeError = e.code === "busy" ? tr("queue.busy") : e.message;
      });
      if (analyzeError || !r.audit || !r.content || !r.viewport) throw new StepError(analyzeError || GENERIC);

      // 3–4: direction
      setStep(2, "active");
      const { direction, ticket } = await postJson<{ direction: Direction; ticket: Ticket }>("/api/direction", { ticket: r.ticket, audit: r.audit, content: r.content, viewport: r.viewport });
      update({ direction, signedDirection: direction, ticket });
      setStep(2, "done");
      setStep(3, "done");

      await designPhase(direction, true, update, () => r);
      saveCache(r);
    } catch (e) {
      failActive();
      setStatus("");
      setError(e instanceof StepError ? e.message : "Lost the connection. Try again, or vote on existing glow-ups.");
    }
  }, []);

  /** Regenerate tokens + homepage with user-adjusted target marks (no new capture). */
  const regenerate = async (moved: Targets) => {
    const base = run.signedDirection ?? savedDirection.current;
    if (!base) return;
    const targets = { ...run.targets, ...moved };
    const direction = applyTargets(base, targets);
    setError("");
    setTab("ba");
    setStreamingHtml("");
    setSteps((prev) => prev.map((s, i) => (i < 4 ? "done" : "pending")));
    let r: Run = { ...run, direction, targets, html: undefined, tokens: undefined, report: undefined, publishKey: undefined };
    setRun(r);
    const update = (patch: Partial<Run>) => {
      r = { ...r, ...patch };
      setRun(r);
    };
    try {
      await designPhase(direction, false, update, () => r);
      if (!slug) saveCache(r);
    } catch (e) {
      failActive();
      setStatus("");
      setError(e instanceof StepError ? e.message : GENERIC);
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (slug) {
      fetch(`/runs/${encodeURIComponent(slug)}/run.json`)
        .then((res) => (res.ok ? res.json() : Promise.reject()))
        .then((saved: Run) => {
          savedDirection.current = saved.direction;
          setRun({ ...saved, viewport: saved.viewport ?? `/runs/${slug}/before.jpg`, full: saved.full ?? `/runs/${slug}/before-full.jpg` });
          setSteps(STEP_LABELS.map(() => "done"));
        })
        .catch(() => setError("That glow-up doesn't exist."));
      return;
    }
    if (!url) return;
    const cached = loadCache(url);
    if (cached?.html) {
      setRun(cached);
      setSteps(STEP_LABELS.map(() => "done"));
      setFromCache(true);
      return;
    }
    void start(url);
  }, [url, slug, start]);

  const host = (() => {
    try {
      return new URL(run.meta?.finalUrl ?? (run.url.startsWith("http") ? run.url : `https://${run.url}`)).hostname;
    } catch {
      return run.url;
    }
  })();

  const facts: Record<number, string | undefined> = {
    0: queued ? tr("queue.wait", { n: queued }) : undefined,
    1: run.audit
      ? `${run.audit.colors.literals} colour literals, ${run.audit.colors.distinct} distinct, ${run.audit.fonts.families.length} font families, ${run.audit.radii.length} radii`
      : undefined,
    4: run.tokens ? `${run.audit?.colors.distinct ?? "?"} colours → 9 tokens` : undefined,
  };

  return (
    <main className="mx-auto max-w-[1280px] px-4 py-8 sm:px-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <h1 className="display break-all text-2xl sm:text-3xl">{host || tr("run.none")}</h1>
        <span className="flex flex-wrap items-center gap-2 sm:gap-4">
          <LangSwitcher />
          <Link href="/" className="text-graphite underline underline-offset-4 hover:text-ink">
            {tr("run.another")}
          </Link>
        </span>
      </div>

      <Stepper labels={STEP_LABELS.map((_, i) => tr(`s${i + 1}`))} states={steps} facts={facts} status={status} />
      {fromCache && (
        <p className="mt-2 text-sm text-graphite">
          {tr("run.cached")}{" "}
          <button onClick={() => void start(url)} className="underline underline-offset-4 hover:text-ink">
            {tr("run.again")}
          </button>
        </p>
      )}

      {error && (
        <section role="alert" className="mt-8 max-w-2xl rounded-frame border border-rule bg-sheet p-6 sm:p-8">
          <h2 className="display text-xl">{tr("err.title")}</h2>
          <p className="mt-2 text-lg text-graphite">{error}</p>
          <p className="mt-1 text-sm text-graphite">{tr("err.free")}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link href="/" className="rounded-control border-[1.5px] border-ink bg-ink px-5 py-2.5 font-semibold text-sheet hover:bg-graphite">
              {tr("err.try")}
            </Link>
            <Link href="/vote" className="rounded-control border-[1.5px] border-ink bg-sheet px-5 py-2.5 font-semibold hover:bg-paper">
              {tr("err.vote")}
            </Link>
          </div>
        </section>
      )}

      {(!error || run.full) && (
      <>
      <div role="tablist" aria-label="Results" className="mt-10 flex flex-wrap gap-x-6 gap-y-2 border-b border-rule">
        {TABS.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`-mb-px border-b-[3px] pb-2 pt-1 text-base ${tab === t ? "border-ink font-semibold" : "border-transparent text-graphite hover:text-ink"}`}
          >
            {tr(`t.${t}`)}
          </button>
        ))}
      </div>

      <div className="mt-8" role="tabpanel">
        {tab === "ba" && (
          <>
            <BeforeAfter run={run} streamingHtml={streamingHtml} />
            <Unlock run={run} slug={slug} />
          </>
        )}
        {tab === "pitch" && (run.direction && run.audit && run.content ? <Pitch direction={run.direction} audit={run.audit} content={run.content} /> : <Waiting what={tr("t.pitch")} />)}
        {tab === "marks" && (run.direction ? <TargetMarks direction={run.direction} onRegenerate={run.audit && run.content && (slug || run.signedDirection) ? (t) => void regenerate(t) : undefined} busy={steps.some((s) => s === "active")} /> : <Waiting what={tr("t.marks")} />)}
        {tab === "audit" && (run.audit && run.content ? <AuditView audit={run.audit} content={run.content} /> : <Waiting what={tr("t.audit")} />)}
        {tab === "tokens" &&
          (run.tokens ? <TokensView result={run.tokens} rawCount={run.audit?.colors.distinct ?? 0} /> : <Waiting what={tr("t.tokens")} />)}
        {tab === "social" && (run.tokens && run.direction && run.content ? <OneSource run={run} /> : <Waiting what={tr("t.social")} />)}
      </div>
      </>
      )}
    </main>
  );
}

function Waiting({ what }: { what: string }) {
  const tr = useT();
  return <p className="text-graphite">{tr("wait", { x: what })}</p>;
}
