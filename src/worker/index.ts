import "dotenv/config";
import {
  getBoss, EVAL_QUEUE, EVAL_DLQ, INGEST_QUEUE, INGEST_DLQ, RAG_EVAL_QUEUE, RAG_EVAL_DLQ, SCORE_QUEUE, SCORE_DLQ,
} from "../lib/queue";
import { onEvalSettled, openSealedExperiments, sweepExperiments, type ScoreJobData } from "../lib/gate/experiments";
import { failScoring, scoreExperiment } from "../lib/gate/score";
import { db } from "../lib/db";
import type { EvalJobData } from "../lib/enqueue-evals";
import { evaluateTrace } from "../lib/evaluators/run";
import { SkipEvaluation } from "../lib/evaluators/types";
import { log } from "../lib/logger";
import type { IngestJobData } from "../lib/rag/documents";
import type { RagEvalJobData } from "../lib/rag/eval";
import {
  handleIngestJob, handleIngestDeadLetter, handleRagEvalJob, handleRagEvalDeadLetter,
} from "../lib/rag/jobs";


import { classify, PermanentError } from "../lib/errors";

/** A run settled: if its trace belongs to a gate experiment, that may complete it. */
async function settled(traceId: string) {
  try {
    await onEvalSettled(traceId);
  } catch (e) {
    // Not fatal: the next settle, the seal or the sweeper gets another chance.
    log.warn("gate.completion_check_failed", { traceId, error: e instanceof Error ? e.message : String(e) });
  }
}

async function handleJob(data: EvalJobData) {
  const { traceId, evaluatorId } = data;

  const claimed = await db.evalRun.updateManyAndReturn({
    where: { traceId, evaluatorId, status: { in: ["queued", "running"] } },
    data: { status: "running", attempts: { increment: 1 } },
  });

  if (claimed.length === 0) {
    log.info("eval.skipped", { traceId, evaluatorId, reason: "already_settled" });
    return;
  }

  const attempt = claimed[0].attempts;
  const startedAt = Date.now();

  try {
    const { result, evaluatorName } = await runEvaluator(traceId, evaluatorId);
    const durationMs = Date.now() - startedAt;

    const { usage, cached, ...verdict } = result;
    await db.evalRun.updateMany({
      where: { traceId, evaluatorId, status: "running" },
      data: {
        status: "done", ...verdict, error: null, cached: cached ?? false,
        model: usage?.model ?? null,
        promptTokens: usage?.promptTokens ?? null,
        completionTokens: usage?.completionTokens ?? null,
        costUsd: usage?.costUsd ?? null,
        latencyMs: usage?.latencyMs ?? null,
      },
    });

    log.info("eval.done", {
      traceId, evaluatorId, evaluator: evaluatorName,
      score: result.score, passed: result.passed, attempt, durationMs, ...(cached && { cached: true }),
      ...(usage && { model: usage.model, tokens: usage.promptTokens + usage.completionTokens, costUsd: usage.costUsd }),
    });
    await settled(traceId);
  } catch (raw) {
    if (raw instanceof SkipEvaluation) {
      await db.evalRun.updateMany({
        where: { traceId, evaluatorId, status: "running" },
        data: { status: "skipped", score: null, passed: null, reasoning: raw.message, error: null },
      });
      log.info("eval.not_applicable", { traceId, evaluatorId, attempt, reason: raw.message });
      await settled(traceId);
      return;
    }
    const err = classify(raw);
    const durationMs = Date.now() - startedAt;

    if (err instanceof PermanentError) {
      await db.evalRun.updateMany({
        where: { traceId, evaluatorId, status: "running" },
        data: { status: "failed", error: `permanent: ${err.message}` },
      });
      log.warn("eval.permanent_fail", { traceId, evaluatorId, attempt, durationMs, error: err.message });
      await settled(traceId);
      return;
    }

    log.warn("eval.transient", { traceId, evaluatorId, attempt, durationMs, error: err.message });
    throw err;
  }
}

async function runEvaluator(traceId: string, evaluatorId: string) {
  const evaluator = await db.evaluator.findUnique({ where: { id: evaluatorId } });
  if (!evaluator) throw new PermanentError(`evaluator ${evaluatorId} not found`);
  const result = await evaluateTrace(evaluator, traceId);
  return { result, evaluatorName: evaluator.name };
}

async function main() {
  const boss = await getBoss();

// Several evaluations at once (each is mostly waiting on a judge call): a 40-case gate run
// with 4 evaluators is 160 runs, about 8 minutes one at a time. The conditional claim in
// handleJob keeps concurrent workers safe.
const EVAL_CONCURRENCY = Math.min(Math.max(Number(process.env.EVAL_CONCURRENCY ?? 4) || 4, 1), 16);
await boss.work<EvalJobData>(
  EVAL_QUEUE,
  { batchSize: 1, pollingIntervalSeconds: 2, localConcurrency: EVAL_CONCURRENCY },
  async (jobs) => {
    await handleJob(jobs[0].data);
  }
);


await boss.work<EvalJobData>(EVAL_DLQ, { batchSize: 1 }, async (jobs) => {
    const { traceId, evaluatorId } = jobs[0].data;

    await db.evalRun.updateMany({
      where: { traceId, evaluatorId, status: { in: ["queued", "running"] } },
      data: { status: "failed", error: "exhausted retries (dead-lettered)" },
    });

        log.error("eval.dead_lettered", { traceId, evaluatorId });
    await settled(traceId);
  });

  // CI gate: compute an experiment's verdict once all its evaluations settled.
  await boss.work<ScoreJobData>(SCORE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 },
    async (jobs) => scoreExperiment(jobs[0].data.experimentId));
  await boss.work<ScoreJobData>(SCORE_DLQ, { batchSize: 1 },
    async (jobs) => failScoring(jobs[0].data.experimentId, "exhausted retries (dead-lettered)"));

  // Fail gate experiments past their deadline, so a CI never waits on a lost job forever.
  const sweep = () => sweepExperiments().catch((e) =>
    log.warn("gate.sweep_failed", { error: e instanceof Error ? e.message : String(e) }));
  await sweep();
  setInterval(sweep, 60_000).unref();

  // RAG queues — batchSize 1 for the same failure-isolation reason as eval-run.
  await boss.work<IngestJobData>(INGEST_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 },
    async (jobs) => handleIngestJob(jobs[0].data));
  await boss.work<IngestJobData>(INGEST_DLQ, { batchSize: 1 },
    async (jobs) => handleIngestDeadLetter(jobs[0].data));
  await boss.work<RagEvalJobData>(RAG_EVAL_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 },
    async (jobs) => handleRagEvalJob(jobs[0].data));
  await boss.work<RagEvalJobData>(RAG_EVAL_DLQ, { batchSize: 1 },
    async (jobs) => handleRagEvalDeadLetter(jobs[0].data));

  console.log(`[worker] listening on "${EVAL_QUEUE}", "${INGEST_QUEUE}", "${RAG_EVAL_QUEUE}" (+ dead-letter queues)`);

  // Cloud Run sends SIGTERM before replacing or stopping an instance and SIGKILLs ~10 s
  // later. Stop polling and give in-flight jobs a few seconds; anything unfinished is
  // retried by pg-boss after its expiry, and the idempotent claims make that safe.
  let stopping = false;
  const stop = async (reason: string, extra: Record<string, unknown> = {}) => {
    if (stopping) return;
    stopping = true;
    log.info("worker.stopping", { reason, ...extra });
    try {
      await boss.stop({ graceful: true, timeout: 8000 });
    } finally {
      await db.$disconnect();
      process.exit(0);
    }
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void stop(sig));

  // Drain mode (WORKER_DRAIN=1), for running the worker as a scheduled Cloud Run job instead
  // of an always-on instance: process whatever is queued, then exit once no job is ready or
  // active for WORKER_IDLE_EXIT_SECONDS, or after WORKER_MAX_SECONDS at the latest. Retries
  // scheduled for later (start_after in the future) are left for the next run.
  if (process.env.WORKER_DRAIN === "1") {
    const idleExitMs = Number(process.env.WORKER_IDLE_EXIT_SECONDS ?? 10) * 1000;
    const maxMs = Number(process.env.WORKER_MAX_SECONDS ?? 480) * 1000;
    const started = Date.now();
    let idleSince: number | null = null;
    const queues = [EVAL_QUEUE, EVAL_DLQ, INGEST_QUEUE, INGEST_DLQ, RAG_EVAL_QUEUE, RAG_EVAL_DLQ, SCORE_QUEUE, SCORE_DLQ];
    const timer = setInterval(async () => {
      try {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`
          select count(*)::int as n from pgboss.job
          where name = any(${queues}::text[])
            and (state = 'active' or (state in ('created', 'retry') and start_after <= now()))`;
        // A gate run being judged (e.g. waiting on a retry's backoff) keeps the worker up too,
        // so a CI isn't left waiting for the next scheduled drain.
        const open = n > 0 ? 0 : await openSealedExperiments();
        const now = Date.now();
        idleSince = n + open > 0 ? null : (idleSince ?? now);
        if (idleSince !== null && now - idleSince >= idleExitMs) {
          clearInterval(timer);
          await stop("drained", { ranMs: now - started });
        } else if (now - started >= maxMs) {
          clearInterval(timer);
          await stop("max_runtime", { ranMs: now - started, pending: n });
        }
      } catch (e) {
        log.warn("worker.drain_check_failed", { error: e instanceof Error ? e.message : String(e) });
      }
    }, 2000);
    console.log(`[worker] drain mode: exit after ${idleExitMs / 1000}s idle, at most ${maxMs / 1000}s`);
    return;
  }

  // A Cloud Run *service* must answer HTTP on $PORT (the fallback when worker pools are not
  // available). Worker pools need no port; the bare health check is harmless there.
  if (process.env.PORT) {
    const { createServer } = await import("http");
    createServer((_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("ok"))
      .listen(Number(process.env.PORT), () => console.log(`[worker] health check on :${process.env.PORT}`));
  }
}

main().catch((err) => {
  console.error("[worker] fatal", err);
  process.exit(1);
});