import { fromPrisma } from "pg-boss";
import type { Prisma } from "@/generated/prisma/client";
import { getBoss, EVAL_QUEUE, EVAL_DLQ } from "./queue";
import { getEvaluator } from "./evaluators";

// If `Prisma.TransactionClient` doesn't resolve with your generator output, use this
// instead — it derives the type from your own client, so it can't drift with versions:
//   import { db } from "./db";
//   type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

export type EvalJobData = {
  traceId: string;
  evaluatorId: string;
  projectId: string;
};

export async function createEvalRunsAndEnqueue(
  tx: Prisma.TransactionClient,
  traceId: string,
  projectId: string,
  traceName?: string,
  /** false = the trace carries no retrieved passages, so RAG evaluators are not queued for it. */
  hasPassages?: boolean
) {
  // Evaluators scoped to a trace name (e.g. RAG judges on "rag.answer") only run on
  // those traces; unscoped evaluators run on every trace, as before.
  const candidates = await tx.evaluator.findMany({
    where: {
      projectId,
      active: true,
      OR: [{ traceName: null }, ...(traceName ? [{ traceName }] : [])],
    },
    select: { id: true, type: true, config: true },
  });
  const evaluators = candidates.filter((e) => {
    if (hasPassages !== false) return true;
    const impl = getEvaluator(e.type);
    const cfg = impl?.configSchema.safeParse(e.config);
    // An invalid config is still queued, so the run fails visibly instead of silently.
    return !(impl && cfg?.success && impl.needsRag(cfg.data as never));
  });

  if (evaluators.length === 0) return 0;
  return enqueueEvalRuns(tx, projectId, evaluators.map((e) => ({ traceId, evaluatorId: e.id })));
}

/**
 * Create queued EvalRuns and their jobs in the caller's transaction. Pairs that already have
 * a run are left alone (no duplicate run, no duplicate job). Returns how many were queued.
 */
export async function enqueueEvalRuns(
  tx: Prisma.TransactionClient,
  projectId: string,
  pairs: { traceId: string; evaluatorId: string; configHash?: string }[]
) {
  if (pairs.length === 0) return 0;
  const created = await tx.evalRun.createManyAndReturn({
    data: pairs.map((p) => ({ ...p, status: "queued" as const })),
    skipDuplicates: true,
    select: { traceId: true, evaluatorId: true },
  });
  if (created.length === 0) return 0;

  const boss = await getBoss();

  // One INSERT for all the jobs (a send() per run is a round trip each).
  await boss.insert(
    EVAL_QUEUE,
    created.map((r) => ({
      data: { traceId: r.traceId, evaluatorId: r.evaluatorId, projectId } satisfies EvalJobData,
      retryLimit: 3,
      retryDelay: 2,          // seconds — never leave this at the 0 default
      retryBackoff: true,
      retryDelayMax: 60,      // cap the exponential growth
      expireInSeconds: 120,
      deadLetter: EVAL_DLQ,
    })),
    { db: fromPrisma(tx) }
  );

  return created.length;
}
