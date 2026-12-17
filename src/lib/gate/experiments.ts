import { fromPrisma } from "pg-boss";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "../db";
import { getEvaluator } from "../evaluators";
import { reserveCiJudgeCalls } from "../judge-usage";
import { log } from "../logger";
import { getBoss, SCORE_QUEUE, SCORE_DLQ } from "../queue";
import {
  evaluatorConfigHash, experimentKey, MAX_OPEN_EXPERIMENTS, type ExperimentInput,
} from "./config";

/** An API error with a status code and a message meant for the CLI user. */
export class GateError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

/** The gate's evaluators as resolved when the experiment was created (stored in gateConfig). */
export type ResolvedGateEvaluator = {
  name: string; id: string; type: string; callsModel: boolean; configHash: string;
  minPassRate?: number; delta?: number;
};
/** The gate as run: decision mode and error rates, and the resolved evaluators. */
export type StoredGateConfig = {
  mode: "regression" | "noninferiority"; alpha: number; delta: number;
  evaluators: ResolvedGateEvaluator[];
};

export type ScoreJobData = { experimentId: string };

/** How long the server waits past the CLI's own timeout (judging can finish after it gives up). */
const DEADLINE_MARGIN_S = 300;
const OPEN = ["running", "sealed", "scoring"] as const;

/**
 * Create an experiment, or return the identical one that already exists (a CI re-run).
 * In one transaction: resolve the gate's evaluators, check the open-experiment limit, and
 * reserve the whole run's judge calls; a rollback returns the reservation.
 */
export async function createExperiment(projectId: string, input: ExperimentInput) {
  const version = await db.datasetVersion.findFirst({
    where: { id: input.datasetVersionId, dataset: { projectId } },
    select: { id: true, caseCount: true },
  });
  if (!version) throw new GateError(404, "dataset version not found in this project");

  const names = input.gate.evaluators.map((e) => e.name);
  const rows = await db.evaluator.findMany({
    where: { projectId, name: { in: names, mode: "insensitive" } },
    select: { id: true, name: true, type: true, config: true },
  });
  const byName = new Map(rows.map((r) => [r.name.toLowerCase(), r]));
  const missing = names.filter((n) => !byName.has(n.toLowerCase()));
  if (missing.length) {
    const all = await db.evaluator.findMany({ where: { projectId }, select: { name: true }, orderBy: { name: "asc" } });
    throw new GateError(422, `unknown evaluator${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`, {
      available: all.map((e) => e.name),
    });
  }

  const evaluators: ResolvedGateEvaluator[] = input.gate.evaluators.map((g) => {
    const r = byName.get(g.name.toLowerCase())!;
    const impl = getEvaluator(r.type);
    const cfg = impl?.configSchema.safeParse(r.config);
    if (!impl || !cfg?.success) throw new GateError(422, `evaluator "${r.name}" has an invalid config; fix it in the dashboard`);
    return {
      name: r.name, id: r.id, type: r.type, callsModel: impl.callsModel(cfg.data as never),
      configHash: evaluatorConfigHash(r.type, r.config),
      ...(g.minPassRate !== undefined && { minPassRate: g.minPassRate }),
      ...((g.delta ?? g.maxDrop) !== undefined && { delta: g.delta ?? g.maxDrop }),
    };
  });
  const evaluatorHashes = Object.fromEntries(evaluators.map((e) => [e.name, e.configHash]));
  const key = experimentKey({
    projectId, datasetVersionId: version.id, gitSha: input.gitSha, gate: input.gate, repeats: input.repeats, evaluatorHashes,
    ...(input.force && { nonce: `${Date.now()}-${Math.random()}` }),
  });

  const existing = await db.experiment.findUnique({ where: { idempotencyKey: key } });
  if (existing && existing.status !== "failed") return { experiment: existing, reused: true };

  const judgeCalls = version.caseCount * input.repeats * evaluators.filter((e) => e.callsModel).length;
  const gateConfig: StoredGateConfig = { mode: input.gate.mode, alpha: input.gate.alpha, delta: input.gate.delta, evaluators };

  const experiment = await db.$transaction(async (tx) => {
    // Serialise creates per project, so the open-experiment check can't race.
    await tx.$executeRaw`select pg_advisory_xact_lock(hashtext(${"experiments:" + projectId}))`;
    if (existing) {
      // A failed run doesn't block a retry: move its key aside and start a new one.
      await tx.experiment.update({ where: { id: existing.id }, data: { idempotencyKey: `${key}:failed:${existing.id}` } });
    }
    const open = await tx.experiment.count({ where: { projectId, status: { in: [...OPEN] } } });
    if (open >= MAX_OPEN_EXPERIMENTS) {
      throw new GateError(409, `this project already has ${open} gate runs in progress (at most ${MAX_OPEN_EXPERIMENTS}); wait for one to finish`);
    }
    const budget = await reserveCiJudgeCalls(tx, projectId, judgeCalls);
    if (!budget.ok) {
      throw new GateError(429, `this run needs ${judgeCalls} judge calls but the project's CI budget has ${budget.remaining} of ${budget.limit} left today (resets 00:00 UTC)`, {
        needed: judgeCalls, remaining: budget.remaining, limit: budget.limit,
      });
    }
    return tx.experiment.create({
      data: {
        projectId, datasetVersionId: version.id, idempotencyKey: key, repeats: input.repeats,
        gitSha: input.gitSha ?? null, gitRef: input.gitRef ?? null, onDefaultBranch: input.onDefaultBranch,
        gateConfig: gateConfig as unknown as Prisma.InputJsonValue,
        evaluatorHashes: evaluatorHashes as Prisma.InputJsonValue,
        judgeCallsReserved: judgeCalls,
        deadlineAt: new Date(Date.now() + (input.timeoutSeconds + DEADLINE_MARGIN_S) * 1000),
      },
    });
  });
  log.info("gate.experiment_created", { projectId, experimentId: experiment.id, cases: version.caseCount, repeats: input.repeats, judgeCalls });
  return { experiment, reused: false };
}

export function storedGate(e: { gateConfig: unknown }): StoredGateConfig {
  // Experiments created before Phase 2 stored only the evaluators (with maxDrop).
  const g = e.gateConfig as Omit<Partial<StoredGateConfig>, "evaluators"> & { evaluators: (ResolvedGateEvaluator & { maxDrop?: number })[] };
  return {
    mode: g.mode ?? "regression", alpha: g.alpha ?? 0.05, delta: g.delta ?? 0.05,
    evaluators: g.evaluators.map(({ maxDrop, ...ev }) => ({ ...ev, ...(ev.delta === undefined && maxDrop !== undefined && { delta: maxDrop }) })),
  };
}

/**
 * Seal: the app has answered every case. Checks no case is missing, fixes expectedRuns, and
 * completes at once if every evaluation already settled. Idempotent.
 */
export async function sealExperiment(projectId: string, experimentId: string) {
  const e = await db.experiment.findFirst({
    where: { id: experimentId, projectId },
    include: { datasetVersion: { select: { caseCount: true } } },
  });
  if (!e) throw new GateError(404, "experiment not found");
  if (e.status === "failed") throw new GateError(409, `experiment failed: ${e.error ?? "unknown error"}`);
  if (e.status !== "running") return e;

  const posted = await db.trace.findMany({ where: { experimentId }, select: { caseKey: true, repeatIndex: true } });
  if (posted.length < e.datasetVersion.caseCount * e.repeats) {
    const have = new Set(posted.map((p) => answerId(p.caseKey!, p.repeatIndex ?? 0, e.repeats)));
    const cases = await db.datasetCase.findMany({ where: { versionId: e.datasetVersionId }, select: { key: true }, orderBy: { key: "asc" } });
    const missing = cases.flatMap((c) => Array.from({ length: e.repeats }, (_, r) => answerId(c.key, r, e.repeats))).filter((id) => !have.has(id));
    throw new GateError(409, `${missing.length} answer${missing.length === 1 ? " is" : "s are"} missing`, { missing: missing.slice(0, 50) });
  }
  const expectedRuns = e.datasetVersion.caseCount * e.repeats * storedGate(e).evaluators.length;
  await db.experiment.updateMany({
    where: { id: experimentId, status: "running" },
    data: { status: "sealed", sealedAt: new Date(), expectedRuns },
  });
  await tryCompleteExperiment(experimentId);
  return db.experiment.findUniqueOrThrow({ where: { id: experimentId } });
}

/**
 * Called after any evaluation of an experiment trace settles, and on seal. Counts settled
 * runs with a query (a counter column would lose updates under concurrent workers); when all
 * are in, claims sealed -> scoring with a conditional update so exactly one caller queues the
 * score job, in the same transaction as the claim.
 */
export async function tryCompleteExperiment(experimentId: string): Promise<boolean> {
  const e = await db.experiment.findUnique({ where: { id: experimentId }, select: { status: true, expectedRuns: true, gateConfig: true } });
  if (!e || e.status !== "sealed") return false;
  const settled = await db.evalRun.count({
    where: {
      trace: { experimentId }, status: { in: ["done", "failed", "skipped"] },
      evaluatorId: { in: storedGate(e).evaluators.map((g) => g.id) },
    },
  });
  if (settled < e.expectedRuns) return false;
  await getBoss();
  return db.$transaction(async (tx) => {
    const claimed = await tx.experiment.updateMany({ where: { id: experimentId, status: "sealed" }, data: { status: "scoring" } });
    if (claimed.count !== 1) return false;
    const boss = await getBoss();
    await boss.insert(SCORE_QUEUE, [{
      data: { experimentId } satisfies ScoreJobData,
      retryLimit: 3, retryDelay: 2, retryBackoff: true, retryDelayMax: 60, expireInSeconds: 120,
      deadLetter: SCORE_DLQ,
    }], { db: fromPrisma(tx) });
    log.info("gate.scoring_claimed", { experimentId, settled });
    return true;
  });
}

/** "key" for single-answer runs, "key#r" when each case is answered several times. */
function answerId(key: string, repeat: number, repeats: number) {
  return repeats > 1 ? `${key}#${repeat}` : key;
}

/** The eval runs of an experiment trace settled: maybe the experiment is complete. */
export async function onEvalSettled(traceId: string) {
  const t = await db.trace.findUnique({ where: { id: traceId }, select: { experimentId: true } });
  if (t?.experimentId) await tryCompleteExperiment(t.experimentId);
}

/**
 * Fail experiments past their deadline (a dead-lettered job or a CI that never sealed would
 * otherwise leave them open forever), recording how far they got.
 */
export async function sweepExperiments(where: Prisma.ExperimentWhereInput = {}) {
  const overdue = await db.experiment.findMany({
    where: { ...where, status: { in: [...OPEN] }, deadlineAt: { lt: new Date() } },
    select: { id: true, status: true, expectedRuns: true, projectId: true },
  });
  for (const e of overdue) {
    const settled = await db.evalRun.count({ where: { trace: { experimentId: e.id }, status: { in: ["done", "failed", "skipped"] } } });
    const error = e.status === "running"
      ? "timed out before the run was sealed (the CLI stopped or not every case was sent)"
      : `timed out while ${e.status === "sealed" ? "judging" : "scoring"}: ${settled} of ${e.expectedRuns} evaluations settled`;
    const n = await db.experiment.updateMany({
      where: { id: e.id, status: e.status }, data: { status: "failed", error, completedAt: new Date() },
    });
    if (n.count) log.warn("gate.experiment_timed_out", { experimentId: e.id, projectId: e.projectId, error });
  }
  return overdue.length;
}

/** Experiments still being judged or scored: the drain worker stays up while any exist. */
export async function openSealedExperiments(): Promise<number> {
  return db.experiment.count({ where: { status: { in: ["sealed", "scoring"] }, deadlineAt: { gt: new Date() } } });
}

/**
 * Check a trace that claims to answer a case of an experiment: the experiment is this
 * project's and still running, and the case is in its dataset version. Returns what the
 * trace needs: the case's reference answer and the gate's evaluators to queue.
 */
export async function experimentCase(projectId: string, ref: { id: string; caseKey: string; repeat?: number }) {
  const e = await db.experiment.findFirst({
    where: { id: ref.id, projectId },
    select: { id: true, status: true, datasetVersionId: true, gateConfig: true, repeats: true },
  });
  if (!e) throw new GateError(404, "experiment not found");
  if (e.status !== "running") throw new GateError(409, `experiment is ${e.status}; traces can only be added while it is running`);
  const c = await db.datasetCase.findUnique({
    where: { versionId_key: { versionId: e.datasetVersionId, key: ref.caseKey } },
    select: { key: true, expected: true },
  });
  if (!c) throw new GateError(422, `case "${ref.caseKey}" is not in this experiment's dataset version`);
  const repeat = ref.repeat ?? 0;
  if (repeat >= e.repeats) throw new GateError(422, `repeat ${repeat} is out of range: this run answers each case ${e.repeats} time${e.repeats === 1 ? "" : "s"} (0-based)`);
  return { experimentId: e.id, caseKey: c.key, repeat, expected: c.expected, evaluators: storedGate(e).evaluators };
}

/** What the CLI polls: status, progress, and the verdict with its stats once complete. */
export async function experimentView(projectId: string, experimentId: string) {
  await sweepExperiments({ id: experimentId, projectId });
  const e = await db.experiment.findFirst({
    where: { id: experimentId, projectId },
    include: { datasetVersion: { select: { caseCount: true, contentHash: true, dataset: { select: { name: true } } } } },
  });
  if (!e) throw new GateError(404, "experiment not found");
  const gate = storedGate(e);
  const [posted, settled] = await Promise.all([
    db.trace.findMany({ where: { experimentId }, select: { caseKey: true, repeatIndex: true } }),
    db.evalRun.count({
      where: { trace: { experimentId }, status: { in: ["done", "failed", "skipped"] }, evaluatorId: { in: gate.evaluators.map((g) => g.id) } },
    }),
  ]);
  return {
    id: e.id, projectId: e.projectId, status: e.status, verdict: e.verdict, error: e.error,
    dataset: { name: e.datasetVersion.dataset.name, version: e.datasetVersion.contentHash.slice(0, 7), cases: e.datasetVersion.caseCount },
    gitSha: e.gitSha, gitRef: e.gitRef, onDefaultBranch: e.onDefaultBranch,
    mode: gate.mode, alpha: gate.alpha, delta: gate.delta, repeats: e.repeats,
    evaluators: gate.evaluators.map((g) => ({ name: g.name, minPassRate: g.minPassRate ?? null, delta: g.delta ?? gate.delta })),
    progress: {
      answersPosted: posted.length, answersExpected: e.datasetVersion.caseCount * e.repeats,
      evaluationsSettled: settled, evaluationsExpected: e.expectedRuns || e.datasetVersion.caseCount * e.repeats * gate.evaluators.length,
    },
    ...(e.status === "running" && { posted: posted.map((p) => ({ key: p.caseKey, repeat: p.repeatIndex ?? 0 })) }),
    judgeCallsReserved: e.judgeCallsReserved,
    baselineExperimentId: e.baselineExperimentId,
    stats: e.stats,
    createdAt: e.createdAt, sealedAt: e.sealedAt, completedAt: e.completedAt,
  };
}
