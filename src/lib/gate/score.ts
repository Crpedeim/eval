import type { Prisma } from "@/generated/prisma/client";
import { releaseCiJudgeCalls } from "../judge-usage";
import { db } from "../db";
import { log } from "../logger";
import { storedGate } from "./experiments";
import type { CaseOutcome, RunResults, RunStatus } from "./outcomes";
import { pairedGate } from "./paired";
import type { Baseline } from "./threshold";

/** Every case's outcome per gate evaluator, for one experiment. */
export async function loadResults(experimentId: string, evaluators: { id: string; name: string }[]): Promise<RunResults> {
  const names = new Map(evaluators.map((e) => [e.id, e.name]));
  const traces = await db.trace.findMany({
    where: { experimentId },
    orderBy: [{ caseKey: "asc" }, { repeatIndex: "asc" }],
    select: {
      id: true, caseKey: true, status: true,
      evalRuns: { where: { evaluatorId: { in: [...names.keys()] } }, select: { evaluatorId: true, status: true, passed: true, score: true } },
    },
  });
  const results: RunResults = new Map();
  for (const t of traces) {
    const byEval = results.get(t.caseKey!) ?? new Map<string, CaseOutcome[]>();
    results.set(t.caseKey!, byEval);
    const add = (name: string, o: CaseOutcome) => byEval.set(name, [...(byEval.get(name) ?? []), o]);
    const seen = new Set<string>();
    for (const r of t.evalRuns) {
      const name = names.get(r.evaluatorId)!;
      seen.add(name);
      add(name, { traceId: t.id, appError: t.status === "error", status: r.status as RunStatus, passed: r.passed, score: r.score });
    }
    // An evaluator with no run row at all still counts as an app error when the app failed.
    for (const name of names.values()) {
      if (!seen.has(name) && t.status === "error") add(name, { traceId: t.id, appError: true, status: "queued", passed: null, score: null });
    }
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

  const stats = pairedGate(gate.evaluators, candidate, baseline, {
    mode: gate.mode, alpha: gate.alpha, delta: gate.delta, seed: e.id, onDefaultBranch: e.onDefaultBranch,
  });
  const judgeIds = gate.evaluators.filter((g) => g.callsModel).map((g) => g.id);
  const runsOf = { trace: { experimentId }, evaluatorId: { in: judgeIds } };
  const [judge, hits, calledOrTried, app] = await Promise.all([
    db.evalRun.aggregate({ where: { ...runsOf, cached: false }, _sum: { costUsd: true }, _count: { model: true } }),
    db.evalRun.count({ where: { ...runsOf, cached: true, status: "done" } }),
    // Runs that may have reached the model: everything not answered by the cache or skipped.
    db.evalRun.count({ where: { ...runsOf, cached: false, status: { in: ["done", "failed"] } } }),
    db.trace.aggregate({ where: { experimentId }, _sum: { costUsd: true } }),
  ]);
  const refund = Math.max(0, e.judgeCallsReserved - calledOrTried);
  const extra = {
    judgeCalls: judge._count.model,
    cacheHits: hits,
    cacheHitRate: hits + judge._count.model > 0 ? hits / (hits + judge._count.model) : null,
    judgeCallsReserved: e.judgeCallsReserved,
    judgeCallsRefunded: refund,
    judgeCostUsd: Number(judge._sum.costUsd ?? 0),
    appCostUsd: Number(app._sum.costUsd ?? 0),
    durationMs: Date.now() - e.createdAt.getTime(),
  };
  const done = await db.$transaction(async (tx) => {
    const r = await tx.experiment.updateMany({
      where: { id: experimentId, status: "scoring" },
      data: {
        status: "complete", verdict: stats.verdict, baselineExperimentId: stats.baselineId,
        stats: { ...stats, ...extra } as unknown as Prisma.InputJsonValue,
        costUsd: extra.judgeCostUsd, completedAt: new Date(),
      },
    });
    if (r.count) await releaseCiJudgeCalls(tx, e.projectId, e.createdAt, refund);
    return r;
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
