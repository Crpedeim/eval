import { z } from "zod";
import type { EvalContext, EvalUsage, EvaluatorImpl } from "./types";
import type { JudgeProvider } from "../providers/types";
import { getJudgeProvider } from "../providers";
import { computeCostUsd } from "../pricing";
import { formatPassages } from "./context";

/** Judge models a user can pick: Flash is the platform's judge model, Pro the larger one. */
export const JUDGE_MODEL_CHOICES = ["flash", "pro"] as const;
export type JudgeModelChoice = (typeof JUDGE_MODEL_CHOICES)[number];

/** The model id a choice runs on. Flash = the provider's configured model (JUDGE_MODEL). */
export function judgeModelId(choice: JudgeModelChoice, provider: Pick<JudgeProvider, "model">): string {
  return choice === "pro" ? (process.env.JUDGE_PRO_MODEL ?? "gemini-3.1-pro-preview") : provider.model;
}

export const JudgeConfig = z.object({
  rubric: z.string().trim().min(1).max(4000),
  threshold: z.number().min(0).max(1).default(0.7),
  model: z.enum(JUDGE_MODEL_CHOICES).default("flash"),
  /** "io": judge the trace's input and output. "rag": the question, retrieved passages and answer. */
  inputs: z.enum(["io", "rag"]).default("io"),
  /**
   * "rubric": one 0..1 score against the rubric. "context_relevance": one relevant / not
   * relevant verdict per retrieved passage; score = share of relevant passages (needs "rag").
   */
  mode: z.enum(["rubric", "context_relevance"]).default("rubric"),
  /** Template the judge was created from, for display only. */
  template: z.string().max(64).optional(),
});
export type JudgeConfig = z.infer<typeof JudgeConfig>;

const JudgeResponse = z.object({
  reasoning: z.string(),
  score: z.number().min(0).max(1),
});

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    reasoning: { type: "string" },
    score: { type: "number" },
  },
  required: ["reasoning", "score"],
};

const SYSTEM = `You are a strict evaluator of AI outputs.
Judge ONLY against the rubric provided. Ignore length and style unless the rubric mentions them.
Write your reasoning FIRST, then assign a score from 0.0 to 1.0.
Be calibrated: 1.0 means fully satisfies the rubric, 0.5 means partially, 0.0 means fails.`;

const PassageVerdicts = z.object({
  passages: z.array(z.object({ n: z.number().int(), relevant: z.boolean(), reason: z.string() })),
});

const PASSAGES_SCHEMA = {
  type: "object",
  properties: {
    passages: {
      type: "array",
      items: {
        type: "object",
        properties: { n: { type: "integer" }, reason: { type: "string" }, relevant: { type: "boolean" } },
        required: ["n", "reason", "relevant"],
      },
    },
  },
  required: ["passages"],
};

const CONTEXT_SYSTEM = `You evaluate the retrieval step of a RAG system.
For EVERY numbered passage, decide whether it contains information that helps answer the QUESTION,
following the criteria given. Give a one-sentence reason first, then the verdict.
Judge each passage on its own; do not judge the answer.`;

export const usesRag = (c: JudgeConfig) => c.inputs === "rag" || c.mode === "context_relevance";

export function judgeUsage(
  model: string,
  u: { promptTokens: number; completionTokens: number; thoughtsTokens: number },
  latencyMs: number
): EvalUsage {
  const billedOutput = u.completionTokens + u.thoughtsTokens;
  return {
    model,
    promptTokens: u.promptTokens,
    completionTokens: billedOutput,
    costUsd: computeCostUsd(model, u.promptTokens, billedOutput),
    latencyMs,
  };
}

/** The prompt a judge sees. Exported for tests. */
export function judgePrompt(ctx: EvalContext, config: JudgeConfig): string {
  if (config.mode === "context_relevance") {
    if (!ctx.rag) throw new Error("context relevance needs retrieved passages");
    return [
      `CRITERIA:\n${config.rubric}`,
      `QUESTION:\n${ctx.rag.question}`,
      `PASSAGES:\n${formatPassages(ctx.rag.passages)}`,
    ].join("\n\n---\n\n");
  }
  if (config.inputs === "rag") {
    if (!ctx.rag) throw new Error("this judge needs retrieved passages");
    return [
      `RUBRIC:\n${config.rubric}`,
      `QUESTION:\n${ctx.rag.question}`,
      `RETRIEVED PASSAGES:\n${formatPassages(ctx.rag.passages)}`,
      `ANSWER TO EVALUATE:\n${ctx.output}`,
    ].join("\n\n---\n\n");
  }
  const reference = (ctx.metadata as { reference?: unknown } | null)?.reference;
  return [
    `RUBRIC:\n${config.rubric}`,
    `INPUT GIVEN TO THE MODEL:\n${ctx.input}`,
    ...(typeof reference === "string" && reference.trim() ? [`REFERENCE ANSWER:\n${reference}`] : []),
    `OUTPUT TO EVALUATE:\n${ctx.output}`,
  ].join("\n\n---\n\n");
}

/** Score = share of passages judged relevant; a passage the judge skipped counts as not relevant. */
export function contextRelevanceResult(
  verdicts: z.infer<typeof PassageVerdicts>["passages"],
  n: number
): { score: number; reasoning: string } {
  const byN = new Map<number, { relevant: boolean; reason: string }>();
  for (const v of verdicts) if (v.n >= 1 && v.n <= n && !byN.has(v.n)) byN.set(v.n, v);
  const relevant = [...byN.values()].filter((v) => v.relevant).length;
  const lines: string[] = [`${relevant} of ${n} retrieved passages are relevant to the question.`];
  for (let i = 1; i <= n; i++) {
    const v = byN.get(i);
    if (!v) lines.push(`[${i}] not judged (counted as not relevant)`);
    else if (!v.relevant) lines.push(`[${i}] not relevant: ${v.reason}`);
  }
  return { score: n === 0 ? 0 : relevant / n, reasoning: lines.join("\n") };
}

/** One judge call; the provider is injectable for tests. */
export async function runJudge(ctx: EvalContext, config: JudgeConfig, provider: JudgeProvider) {
  const model = judgeModelId(config.model, provider);
  const prompt = judgePrompt(ctx, config);

  if (config.mode === "context_relevance") {
    const n = ctx.rag!.passages.length;
    const res = await provider.complete({ system: CONTEXT_SYSTEM, prompt, schema: PASSAGES_SCHEMA, model });
    const parsed = PassageVerdicts.safeParse(res.data);
    if (!parsed.success) throw new Error(`judge returned unparseable response: ${parsed.error.message}`);
    const { score, reasoning } = contextRelevanceResult(parsed.data.passages, n);
    return { score, passed: score >= config.threshold, reasoning, usage: judgeUsage(res.model, res.usage, res.latencyMs) };
  }

  const res = await provider.complete({ system: SYSTEM, prompt, schema: RESPONSE_SCHEMA, model });
  const parsed = JudgeResponse.safeParse(res.data);
  if (!parsed.success) throw new Error(`judge returned unparseable response: ${parsed.error.message}`);
  return {
    score: parsed.data.score,
    passed: parsed.data.score >= config.threshold,
    reasoning: parsed.data.reasoning,
    usage: judgeUsage(res.model, res.usage, res.latencyMs),
  };
}

export const llmJudgeEvaluator: EvaluatorImpl<JudgeConfig> = {
  type: "llm_judge",
  configSchema: JudgeConfig as z.ZodType<JudgeConfig>,
  needsRag: usesRag,
  callsModel: () => true,
  run: (ctx, config) => runJudge(ctx, config, getJudgeProvider()),
  cacheMaterial: (ctx, config) => ({
    system: config.mode === "context_relevance" ? CONTEXT_SYSTEM : SYSTEM,
    prompt: judgePrompt(ctx, config),
  }),
};
