/**
 * Evaluators managed from the dashboard: validation, limits, create / edit / pause / delete,
 * a one-off test run, and evaluating recent traces. Callers (TenantScope) check that the user
 * may access the project; every function here also checks that rows belong to it.
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "./db";
import { getBoss } from "./queue";
import { enqueueEvalRuns } from "./enqueue-evals";
import { getEvaluator } from "./evaluators";
import { evaluateTrace } from "./evaluators/run";
import { SkipEvaluation } from "./evaluators/types";
import { judgeUsageToday } from "./judge-usage";
import { getJudgeProvider } from "./providers";
import { JUDGE_MODEL_CHOICES, judgeModelId } from "./evaluators/llm-judge";
import { rateFor } from "./pricing";

/** The judge models a user can pick, with their current per-1M-token prices (null if unpriced). */
export function judgeModels() {
  const provider = getJudgeProvider();
  return JUDGE_MODEL_CHOICES.map((choice) => {
    const id = judgeModelId(choice, provider);
    const r = rateFor(id, 0);
    return { choice, id, input: r?.input ?? null, output: r?.output ?? null };
  });
}

export const MAX_EVALUATORS = 8;
/** "Evaluate recent traces" queues at most this many runs for a new evaluator. */
export const BACKFILL_LIMIT = 50;
/** The test picker offers this many recent traces. */
export const TEST_TRACE_CHOICES = 20;

export class EvaluatorInputError extends Error {}

const EvaluatorInput = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(64, "Name is at most 64 characters")
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Use letters, digits, dots, dashes and underscores"),
  type: z.enum(["llm_judge", "assertion"]),
  config: z.unknown(),
  traceName: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .transform((v) => v || null),
});
export type EvaluatorInput = z.input<typeof EvaluatorInput>;

export type ValidEvaluator = {
  name: string;
  type: "llm_judge" | "assertion";
  config: Record<string, unknown>;
  traceName: string | null;
  needsRag: boolean;
  callsModel: boolean;
};

/** Validate a submitted evaluator with its type's own config schema (defaults applied). */
export function validateEvaluator(input: unknown): ValidEvaluator {
  const base = EvaluatorInput.safeParse(input);
  if (!base.success) throw new EvaluatorInputError(base.error.issues[0].message);
  const impl = getEvaluator(base.data.type)!;
  const cfg = impl.configSchema.safeParse(base.data.config);
  if (!cfg.success) {
    const i = cfg.error.issues[0];
    throw new EvaluatorInputError(`${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
  }
  const config = cfg.data as Record<string, unknown>;
  return {
    name: base.data.name,
    type: base.data.type,
    config,
    traceName: base.data.traceName,
    needsRag: impl.needsRag(config as never),
    callsModel: impl.callsModel(config as never),
  };
}

async function assertNameFree(tx: Prisma.TransactionClient, projectId: string, name: string, exceptId?: string) {
  const clash = await tx.evaluator.findFirst({
    where: { projectId, name: { equals: name, mode: "insensitive" }, ...(exceptId && { id: { not: exceptId } }) },
    select: { id: true },
  });
  if (clash) throw new EvaluatorInputError(`An evaluator named "${name}" already exists in this project`);
}

/** Most recent traces an evaluator applies to: by trace name, and with passages if it needs them. */
function matchingTraces(projectId: string, e: Pick<ValidEvaluator, "traceName" | "needsRag">, take: number) {
  return db.trace.findMany({
    where: {
      projectId,
      experimentId: null, // gate runs are judged only by their gate's evaluators
      ...(e.traceName && { name: e.traceName }),
      ...(e.needsRag && { spans: { some: { kind: "retrieval" } } }),
    },
    orderBy: { createdAt: "desc" },
    take,
    select: { id: true, name: true, createdAt: true, output: true },
  });
}

export async function createEvaluator(projectId: string, input: unknown, opts: { backfill?: boolean } = {}) {
  const e = validateEvaluator(input);
  const backfillTraces = opts.backfill ? await backfillCandidates(projectId, e) : [];
  await getBoss(); // resolve before opening the transaction, as the trace route does

  return db.$transaction(async (tx) => {
    // Serialize evaluator creation per project so two concurrent requests can't pass the
    // limit or the name check together.
    await tx.$executeRaw`select pg_advisory_xact_lock(hashtext(${`evaluators:${projectId}`}))`;
    const count = await tx.evaluator.count({ where: { projectId } });
    if (count >= MAX_EVALUATORS) {
      throw new EvaluatorInputError(`A project can have at most ${MAX_EVALUATORS} evaluators; delete one first`);
    }
    await assertNameFree(tx, projectId, e.name);
    const created = await tx.evaluator.create({
      data: { projectId, name: e.name, type: e.type, config: e.config as Prisma.InputJsonValue, traceName: e.traceName, active: true },
      select: { id: true, name: true },
    });
    const queued = await enqueueEvalRuns(tx, projectId, backfillTraces.map((t) => ({ traceId: t.id, evaluatorId: created.id })));
    return { ...created, queued };
  });
}

/** Recent matching traces for "Evaluate recent traces", no more than today's remaining judge calls. */
async function backfillCandidates(projectId: string, e: ValidEvaluator) {
  let take = BACKFILL_LIMIT;
  if (e.callsModel) {
    const u = await judgeUsageToday(projectId);
    if (u.limit !== null) take = Math.max(0, Math.min(take, u.limit - u.used));
  }
  return take > 0 ? matchingTraces(projectId, e, take) : [];
}

export async function updateEvaluator(projectId: string, evaluatorId: string, input: unknown) {
  const e = validateEvaluator(input);
  return db.$transaction(async (tx) => {
    const existing = await tx.evaluator.findFirst({ where: { id: evaluatorId, projectId }, select: { type: true } });
    if (!existing) throw new EvaluatorInputError("Evaluator not found in this project");
    if (existing.type !== e.type) throw new EvaluatorInputError("An evaluator's type can't be changed; create a new one");
    await assertNameFree(tx, projectId, e.name, evaluatorId);
    // Edits apply to future runs; settled results keep the verdict they were given.
    return tx.evaluator.update({
      where: { id: evaluatorId },
      data: { name: e.name, config: e.config as Prisma.InputJsonValue, traceName: e.traceName },
      select: { id: true, name: true },
    });
  });
}

export async function setEvaluatorActive(projectId: string, evaluatorId: string, active: boolean) {
  const { count } = await db.evaluator.updateMany({ where: { id: evaluatorId, projectId }, data: { active } });
  if (count === 0) throw new EvaluatorInputError("Evaluator not found in this project");
}

/** Deletes the evaluator and its results (EvalRun cascades). Queued jobs then find no run and exit. */
export async function deleteEvaluator(projectId: string, evaluatorId: string) {
  const { count } = await db.evaluator.deleteMany({ where: { id: evaluatorId, projectId } });
  if (count === 0) throw new EvaluatorInputError("Evaluator not found in this project");
}

export type TestOutcome =
  | { kind: "result"; score: number; passed: boolean; reasoning: string; model: string | null; tokens: number | null; costUsd: number | null; latencyMs: number | null }
  | { kind: "skipped"; reason: string }
  | { kind: "error"; message: string };

/** Run an unsaved evaluator once on one of the project's traces. Nothing is stored except the judge-call count. */
export async function testEvaluator(projectId: string, input: unknown, traceId: string): Promise<TestOutcome> {
  const e = validateEvaluator(input);
  const trace = await db.trace.findFirst({ where: { id: traceId, projectId }, select: { id: true } });
  if (!trace) throw new EvaluatorInputError("Trace not found in this project");
  try {
    const r = await evaluateTrace({ type: e.type, config: e.config, projectId }, traceId);
    return {
      kind: "result", score: r.score, passed: r.passed, reasoning: r.reasoning,
      model: r.usage?.model ?? null,
      tokens: r.usage ? r.usage.promptTokens + r.usage.completionTokens : null,
      costUsd: r.usage?.costUsd ?? null,
      latencyMs: r.usage?.latencyMs ?? null,
    };
  } catch (err) {
    if (err instanceof SkipEvaluation) return { kind: "skipped", reason: err.message };
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

/** Traces to offer in the test picker: recent ones of the project, newest first. */
export async function testTraceChoices(projectId: string) {
  const traces = await db.trace.findMany({
    where: { projectId, experimentId: null },
    orderBy: { createdAt: "desc" },
    take: TEST_TRACE_CHOICES,
    select: { id: true, name: true, createdAt: true, output: true, spans: { where: { kind: "retrieval" }, select: { id: true }, take: 1 } },
  });
  return traces.map((t) => ({
    id: t.id, name: t.name, createdAt: t.createdAt.toISOString(),
    preview: t.output.slice(0, 80), hasPassages: t.spans.length > 0,
  }));
}
