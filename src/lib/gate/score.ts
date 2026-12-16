import type { Prisma } from "@/generated/prisma/client";
import { db } from "../db";
import { log } from "../logger";
import { storedGate } from "./experiments";
import { scoreGate, type Baseline, type RunResults, type RunStatus } from "./threshold";

/** Every case's outcome per gate evaluator, for one experiment. */
export async function loadResults(experimentId: string, evaluators: { id: string; name: string }[]): Promise<RunResults> {
  const names = new Map(evaluators.map((e) => [e.id, e.name]));
  const traces = await db.trace.findMany({
    where: { experimentId },
    select: {
      id: true, caseKey: true, status: true,
      evalRuns: { where: { evaluatorId: { in: [...names.keys()] } }, select: { evaluatorId: true, status: true, passed: true, score: true } },
    },
  });
  const results: RunResults = new Map();
  for (const t of traces) {
    const byEval = new Map();
    for (const r of t.evalRuns) {
      byEval.set(names.get(r.evaluatorId)!, {
        traceId: t.id, appError: t.status === "error", status: r.status as RunStatus, passed: r.passed, score: r.score,
      });
    }
    // An evaluator with no run row at all still counts as an app error when the app failed.
    for (const name of names.values()) {
      if (!byEval.has(name) && t.status === "error") byEval.set(name, { traceId: t.id, appError: true, status: "queued", passed: null, score: null });
    }
    results.set(t.caseKey!, byEval);
  }
  return results;
}

/**
 * The baseline: the newest passing experiment on the default branch with the same dataset
 * version that ran at least one of these evaluators under the same config. Only passing runs
 * qualify, so one bad merge can't lower the bar for everything after it.
 */
export async function findBaseline(e: { id: string; projectId: string; datasetVersionId: string; createdAt: Date }, hashes: Record<string, string>) {
  const candidates = await db.experiment.findMany({
    where: {
      projectId: e.projectId, datasetVersionId: e.datasetVersionId, id: { not: e.id },
      status: "complete", verdict: "pass", onDefaultBranch: true, createdAt: { lt: e.createdAt },
    },
    orderBy: { completedAt: "desc" },
    take: 10,
    select: { id: true, evaluatorHashes: true, gateConfig: true },
  });
  return candidates.find((c) => {
    const h = c.evaluatorHashes as Record<string, string>;
    return Object.entries(hashes).some(([name, hash]) => h[name] === hash);
  }) ?? null;
}

/** The score job: compute the verdict once every evaluation has settled. Idempotent. */
export async function scoreExperiment(experimentId: string) {
  const e = await db.experiment.findUnique({ where: { id: experimentId } });
  if (!e || e.status !== "scoring") return;
  const gate = storedGate(e);
  const hashes = e.evaluatorHashes as Record<string, string>;
  const candidate = await loadResults(e.id, gate.evaluators);

  const b = await findBaseline(e, hashes);
  let baseline: Baseline | null = null;
  if (b) baseline = { id: b.id, hashes: b.evaluatorHashes as Record<string, string>, results: await loadResults(b.id, storedGate(b).evaluators) };

  const stats = scoreGate(gate.evaluators, candidate, baseline);
  const [judge, app] = await Promise.all([
    db.evalRun.aggregate({
      where: { trace: { experimentId }, evaluatorId: { in: gate.evaluators.map((g) => g.id) } },
      _sum: { costUsd: true, promptTokens: true, completionTokens: true },
      _count: { model: true },
    }),
    db.trace.aggregate({ where: { experimentId }, _sum: { costUsd: true } }),
  ]);
  const extra = {
    judgeCalls: judge._count.model,
    judgeCostUsd: Number(judge._sum.costUsd ?? 0),
    appCostUsd: Number(app._sum.costUsd ?? 0),
    durationMs: Date.now() - e.createdAt.getTime(),
  };
  const done = await db.experiment.updateMany({
    where: { id: experimentId, status: "scoring" },
    data: {
      status: "complete", verdict: stats.verdict, baselineExperimentId: stats.baselineId,
      stats: { ...stats, ...extra } as unknown as Prisma.InputJsonValue,
      costUsd: extra.judgeCostUsd, completedAt: new Date(),
    },
  });
  if (done.count) log.info("gate.experiment_scored", { experimentId, verdict: stats.verdict, regressions: stats.regressions.length, ...extra });
}

/** The score job exhausted its retries: fail the experiment with the reason. */
export async function failScoring(experimentId: string, reason: string) {
  await db.experiment.updateMany({
    where: { id: experimentId, status: "scoring" },
    data: { status: "failed", error: `scoring failed: ${reason}`, completedAt: new Date() },
  });
}
