/**
 * Read models for the project pages, keyed by projectId and **not** access-checked: callers
 * must authorize first (TenantScope.assertProject for the app; the fixed DEMO_PROJECT_ID for
 * the public demo). Everything returned is plain JSON (ISO strings, plain numbers) so it can be
 * cached and passed to client components.
 */
import type { Prisma } from "@/generated/prisma/client";
import { ragContext } from "./evaluators/context";
import { describeEvaluator } from "./evaluators/describe";
import { db } from "./db";
import {
  timeSeries, evalSummary, latencyStats, latencyDaily, retryHealth, evalTrend, recentEvalFailures,
  ragSpanStats, ragRequestStats, projectSummaries,
} from "./metrics";
import { ragEvalReport } from "./rag/report";

/** Dates become ISO strings, Prisma Decimals become strings: what JSON round-tripping does. */
export type Jsonify<T> = T extends Date
  ? string
  : T extends Prisma.Decimal
    ? string
    : T extends (infer U)[]
      ? Jsonify<U>[]
      : T extends object
        ? { [K in keyof T]: Jsonify<T[K]> }
        : T;

export const plain = <T>(v: T): Jsonify<T> => JSON.parse(JSON.stringify(v));

export type Window = { days: number; until?: Date };

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// ---- overview ---------------------------------------------------------------------------

export async function projectOverview(projectId: string, { days, until = new Date() }: Window) {
  const prevUntil = new Date(until.getTime() - days * 86_400_000);
  const [series2, evals, evalsPrev, latency, latencyPrev, latencyByDay, retries, failures] = await Promise.all([
    timeSeries(projectId, days * 2, until), // current window + the one before it, for deltas
    evalSummary(projectId, days, until),
    evalSummary(projectId, days, prevUntil),
    latencyStats(projectId, days, until),
    latencyStats(projectId, days, prevUntil),
    latencyDaily(projectId, days, until),
    retryHealth(projectId, days, until),
    recentEvalFailures(projectId, 6, until),
  ]);
  const prev = series2.slice(0, days);
  const series = series2.slice(days);
  const passRate = (rows: typeof evals) => {
    const passed = sum(rows.map((r) => r.passed));
    const settled = sum(rows.map((r) => r.passed + r.failed));
    return settled ? passed / settled : null;
  };
  return plain({
    days,
    until,
    series,
    latencyByDay,
    evals,
    retries,
    failures,
    totals: {
      traces: sum(series.map((p) => p.traces)),
      costUsd: sum(series.map((p) => p.costUsd)),
      tokens: sum(series.map((p) => p.promptTokens + p.completionTokens)),
      p95: latency.p95,
      p50: latency.p50,
      passRate: passRate(evals),
    },
    previous: {
      traces: sum(prev.map((p) => p.traces)),
      costUsd: sum(prev.map((p) => p.costUsd)),
      tokens: sum(prev.map((p) => p.promptTokens + p.completionTokens)),
      p95: latencyPrev.p95,
      passRate: passRate(evalsPrev),
    },
  });
}
export type ProjectOverview = Awaited<ReturnType<typeof projectOverview>>;

// ---- traces -----------------------------------------------------------------------------

export type TraceResultFilter = "pass" | "fail" | "error" | "pending";
export type TraceFilters = {
  q?: string; model?: string; result?: TraceResultFilter; page?: number; perPage?: number;
  /** A CI gate experiment's traces instead of production traffic. */
  experiment?: string;
};

const RESULT_WHERE: Record<TraceResultFilter, Prisma.TraceWhereInput> = {
  // every evaluation ran and passed
  // every verdict passed (skipped runs have no verdict), and there is at least one verdict
  pass: { AND: [
    { evalRuns: { some: { status: "done" } } },
    { evalRuns: { every: { OR: [{ status: "done", passed: true }, { status: "skipped" }] } } },
  ] },
  fail: { evalRuns: { some: { status: "done", passed: false } } },
  error: { evalRuns: { some: { status: "failed" } } },
  pending: { evalRuns: { some: { status: { in: ["queued", "running"] } } } },
};

export async function projectTraces(projectId: string, f: TraceFilters = {}) {
  const perPage = Math.min(Math.max(f.perPage ?? 25, 1), 100);
  const page = Math.max(f.page ?? 1, 1);
  const q = f.q?.trim();
  const where: Prisma.TraceWhereInput = {
    projectId,
    experimentId: f.experiment ?? null,
    ...(f.model ? { model: f.model } : {}),
    ...(f.result ? RESULT_WHERE[f.result] : {}),
    ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { id: q }] } : {}),
  };
  const [rows, total, models] = await Promise.all([
    db.trace.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * perPage,
      take: perPage,
      select: {
        id: true, name: true, model: true, status: true, latencyMs: true, costUsd: true,
        promptTokens: true, completionTokens: true, createdAt: true,
        _count: { select: { spans: true } },
        evalRuns: {
          select: { status: true, passed: true, score: true, evaluator: { select: { name: true } } },
          orderBy: { evaluator: { name: "asc" } },
        },
      },
    }),
    db.trace.count({ where }),
    db.trace.findMany({ where: { projectId, experimentId: f.experiment ?? null }, select: { model: true }, distinct: ["model"], orderBy: { model: "asc" } }),
  ]);
  return plain({
    page,
    perPage,
    total,
    pages: Math.max(1, Math.ceil(total / perPage)),
    models: models.map((m) => m.model),
    rows: rows.map((t) => ({
      id: t.id, name: t.name, model: t.model, status: t.status, latencyMs: t.latencyMs,
      costUsd: Number(t.costUsd), tokens: t.promptTokens + t.completionTokens, createdAt: t.createdAt,
      spans: t._count.spans,
      evals: t.evalRuns.map((r) => ({ evaluator: r.evaluator.name, status: r.status, passed: r.passed, score: r.score })),
    })),
  });
}
export type ProjectTraces = Awaited<ReturnType<typeof projectTraces>>;

/** One trace with spans and evaluations, or null if it is not in this project. */
export async function traceDetail(projectId: string, traceId: string) {
  const t = await db.trace.findFirst({
    where: { id: traceId, projectId },
    include: {
      spans: { orderBy: { startedAt: "asc" } },
      evalRuns: { include: { evaluator: { select: { name: true, type: true, config: true } } }, orderBy: { evaluator: { name: "asc" } } },
    },
  });
  if (!t) return null;
  return plain({
    id: t.id, name: t.name, model: t.model, status: t.status, input: t.input, output: t.output,
    latencyMs: t.latencyMs, costUsd: Number(t.costUsd), promptTokens: t.promptTokens,
    completionTokens: t.completionTokens, createdAt: t.createdAt, metadata: t.metadata,
    spans: t.spans.map((s) => ({ ...s, costUsd: Number(s.costUsd) })),
    // what the RAG evaluators were shown, if the trace carries retrieved passages
    passages: ragContext(t, t.spans)?.passages ?? null,
    evals: t.evalRuns.map((r) => {
      const cfg = (r.evaluator.config ?? {}) as { threshold?: number; rule?: string };
      return {
        id: r.id, evaluator: r.evaluator.name, type: r.evaluator.type, rule: cfg.rule ?? null,
        label: describeEvaluator(r.evaluator.type, r.evaluator.config),
        threshold: r.evaluator.type === "llm_judge" ? cfg.threshold ?? 0.7 : null,
        status: r.status, passed: r.passed, score: r.score, reasoning: r.reasoning, error: r.error,
        attempts: r.attempts, model: r.model, promptTokens: r.promptTokens, completionTokens: r.completionTokens,
        costUsd: r.costUsd === null ? null : Number(r.costUsd), latencyMs: r.latencyMs, updatedAt: r.updatedAt,
      };
    }),
  });
}
export type TraceDetail = NonNullable<Awaited<ReturnType<typeof traceDetail>>>;

// ---- evaluations ------------------------------------------------------------------------

export async function evaluationsOverview(projectId: string, { days, until = new Date() }: Window) {
  const [evaluators, summary, trend, failures] = await Promise.all([
    db.evaluator.findMany({
      where: { projectId },
      orderBy: { name: "asc" },
      select: { id: true, name: true, type: true, config: true, traceName: true, active: true },
    }),
    evalSummary(projectId, days, until),
    evalTrend(projectId, days, until),
    recentEvalFailures(projectId, 20, until),
  ]);
  const byName = new Map(summary.map((s) => [s.evaluator, s]));
  return plain({
    days,
    until,
    failures,
    evaluators: evaluators.map((e) => {
      const cfg = (e.config ?? {}) as { threshold?: number; rule?: string; rubric?: string; value?: string };
      const s = byName.get(e.name);
      return {
        id: e.id, name: e.name, type: e.type, active: e.active, traceName: e.traceName,
        threshold: e.type === "llm_judge" ? cfg.threshold ?? 0.7 : null,
        rule: cfg.rule ?? null,
        rubric: cfg.rubric ?? null,
        config: (e.config ?? {}) as Record<string, unknown>,
        stats: s ?? null,
        trend: trend.filter((p) => p.evaluator === e.name).map((p) => ({ bucket: p.bucket, passRate: p.settled ? p.passed / p.settled : null, settled: p.settled })),
      };
    }),
  });
}
export type EvaluationsOverview = Awaited<ReturnType<typeof evaluationsOverview>>;

// ---- RAG --------------------------------------------------------------------------------

export async function ragOverview(projectId: string, { days, until = new Date() }: Window) {
  const [docs, spans, requests, runs] = await Promise.all([
    db.document.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      // never ship raw content/bytes to a page
      select: { id: true, name: true, kind: true, status: true, sizeBytes: true, chunkCount: true, attempts: true, error: true, stats: true, createdAt: true },
    }),
    ragSpanStats(projectId, days, until),
    ragRequestStats(projectId, days, until),
    db.ragEvalRun.findMany({ where: { projectId }, orderBy: { createdAt: "desc" }, take: 10, select: { id: true } }),
  ]);
  const reports = (await Promise.all(runs.map((r) => ragEvalReport(r.id)))).filter((r) => r !== null);
  return plain({
    days,
    docs,
    spans,
    requests,
    // the run list only needs the summary, not every question
    evalRuns: reports.map(({ rows, ...summary }) => ({ ...summary, questions: rows.length })),
  });
}
export type RagOverview = Awaited<ReturnType<typeof ragOverview>>;

/** An eval run's full report, or null if the run is not in this project. */
export async function ragEvalRunReport(projectId: string, runId: string) {
  const run = await db.ragEvalRun.findFirst({ where: { id: runId, projectId }, select: { id: true } });
  if (!run) return null;
  const report = await ragEvalReport(run.id);
  if (!report) return null;
  // judge reasoning per question, for the expandable rows
  const reasoning = await db.evalRun.findMany({
    where: { trace: { ragEvalItems: { some: { runId } } } },
    select: { traceId: true, reasoning: true, error: true, evaluator: { select: { name: true } } },
  });
  const items = await db.ragEvalItem.findMany({ where: { runId }, select: { id: true, evidence: true } });
  const evidence = new Map(items.map((i) => [i.id, i.evidence as string[]]));
  return plain({
    ...report,
    rows: report.rows.map((row) => ({
      ...row,
      evidence: evidence.get(row.id) ?? [],
      judgeNotes: reasoning
        .filter((r) => r.traceId === row.traceId)
        .map((r) => ({ evaluator: r.evaluator.name, reasoning: r.reasoning, error: r.error })),
    })),
  });
}
export type RagEvalRunReport = NonNullable<Awaited<ReturnType<typeof ragEvalRunReport>>>;

// ---- projects ---------------------------------------------------------------------------

export async function projectCards(projects: { id: string; name: string; createdAt: Date }[]) {
  const { totals, daily } = await projectSummaries(projects.map((p) => p.id));
  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - (13 - i));
    return d.toISOString().slice(0, 10);
  });
  return plain(
    projects.map((p) => {
      const t = totals.find((x) => x.projectId === p.id);
      const counts = new Map(daily.filter((d) => d.projectId === p.id).map((d) => [d.bucket, d.traces]));
      return {
        id: p.id, name: p.name, createdAt: p.createdAt,
        traces7d: t?.traces ?? 0, cost7d: t?.costUsd ?? 0, passRate7d: t?.passRate ?? null,
        evalRuns7d: t?.evalRuns ?? 0, lastTraceAt: t?.lastTraceAt ?? null,
        spark: days.map((d) => counts.get(d) ?? 0),
      };
    })
  );
}
export type ProjectCard = Awaited<ReturnType<typeof projectCards>>[number];
