import { z } from "zod";
import type { EvaluatorType } from "@/generated/prisma/client";
import type { RagContext } from "./context";

export type EvalContext = {
  input: string;
  output: string;
  model: string;
  metadata: unknown;
  /** Question and retrieved passages; present only for evaluators that need them. */
  rag?: RagContext;
};

/** Model usage of an evaluator that calls a model (llm_judge); cost from the price table. */
export type EvalUsage = {
  model: string;
  promptTokens: number;
  /** Output tokens including hidden reasoning tokens, i.e. everything billed as output. */
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
};

export type EvalResult = {
  score: number;      // 0..1
  passed: boolean;
  reasoning: string;
  usage?: EvalUsage;
  /** The verdict came from the judge cache (no model call). */
  cached?: boolean;
};

/**
 * Thrown when an evaluator does not apply to a trace (a RAG evaluator on a trace with no
 * retrieved passages) or may not run (daily judge limit). The run settles as `skipped`, with
 * the message as its reasoning: not a failure, and not retried.
 */
export class SkipEvaluation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkipEvaluation";
  }
}

export interface EvaluatorImpl<C = unknown> {
  type: EvaluatorType;
  configSchema: z.ZodType<C>;
  /** True if run() reads ctx.rag; the runner then loads the trace's retrieved passages. */
  needsRag(config: C): boolean;
  /** True if run() calls a model; such runs count toward the project's daily judge limit. */
  callsModel(config: C): boolean;
  run(ctx: EvalContext, config: C): Promise<EvalResult>;
  /** Exactly what a model-calling evaluator shows the model, for the judge cache key. */
  cacheMaterial?(ctx: EvalContext, config: C): unknown;
}
