import { createHash } from "node:crypto";
import { z } from "zod";
import { getEvaluator } from "../evaluators";
import { judgeModelId } from "../evaluators/llm-judge";

/** Limits for one dataset version. A gate run judges every case, so these bound its cost. */
export const MAX_CASES = 200;
export const MAX_CASE_INPUT = 20_000;
export const MAX_GATE_EVALUATORS = 8;
export const MAX_OPEN_EXPERIMENTS = 2;
export const MAX_TIMEOUT_SECONDS = 3600;

export const CaseKey = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/, "keys use letters, digits, dots, dashes and underscores (at most 80)");

export const DatasetCaseInput = z.object({
  key: CaseKey,
  input: z.string().min(1).max(MAX_CASE_INPUT),
  expected: z.string().max(MAX_CASE_INPUT).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type DatasetCaseInput = z.infer<typeof DatasetCaseInput>;

export const DatasetVersionInput = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "dataset names use letters, digits, dots, dashes and underscores"),
  cases: z.array(DatasetCaseInput).min(1).max(MAX_CASES).superRefine((cases, ctx) => {
    const seen = new Set<string>();
    cases.forEach((c, i) => {
      if (seen.has(c.key)) ctx.addIssue({ code: "custom", path: [i, "key"], message: `duplicate key "${c.key}"` });
      seen.add(c.key);
    });
  }),
});

/** One evaluator in a gate: which project evaluator, and the thresholds it must meet. */
export const GateEvaluator = z.object({
  name: z.string().min(1).max(64),
  /** Fail if this evaluator's pass rate is below this (0..1). */
  minPassRate: z.number().min(0).max(1).optional(),
  /** Fail if the pass rate drops by more than this vs the baseline (0..1, pass-rate units). */
  maxDrop: z.number().min(0).max(1).optional(),
});

export const GateConfig = z.object({
  evaluators: z.array(GateEvaluator).min(1).max(MAX_GATE_EVALUATORS).superRefine((evs, ctx) => {
    const seen = new Set<string>();
    evs.forEach((e, i) => {
      if (seen.has(e.name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `"${e.name}" is listed twice` });
      seen.add(e.name);
      if (e.minPassRate === undefined && e.maxDrop === undefined) {
        ctx.addIssue({ code: "custom", path: [i], message: `"${e.name}" needs minPassRate, maxDrop or both` });
      }
    });
  }),
});
export type GateConfig = z.infer<typeof GateConfig>;

export const ExperimentInput = z.object({
  datasetVersionId: z.string().min(1),
  gate: GateConfig,
  gitSha: z.string().max(80).optional(),
  gitRef: z.string().max(200).optional(),
  onDefaultBranch: z.boolean().default(false),
  timeoutSeconds: z.number().int().min(60).max(MAX_TIMEOUT_SECONDS).default(900),
  /** A new experiment even if an identical one exists (the CLI's --force). */
  force: z.boolean().default(false),
});
export type ExperimentInput = z.infer<typeof ExperimentInput>;

/** JSON with object keys sorted, so equal values always hash the same. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Content hash of a dataset version: independent of case order, exact about every byte. */
export function datasetHash(cases: DatasetCaseInput[]): string {
  const sorted = [...cases].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return sha256(stableStringify(sorted.map((c) => [c.key, c.input, c.expected ?? null, c.metadata ?? null])));
}

/**
 * What an evaluator's verdicts depend on: its type, its parsed config (defaults applied) and,
 * for judges, the concrete model id. A baseline judged under a different hash measured a
 * different rubric, so it is never compared.
 */
export function evaluatorConfigHash(type: string, config: unknown): string {
  const impl = getEvaluator(type);
  const parsed = impl?.configSchema.safeParse(config);
  const cfg = parsed?.success ? parsed.data : config;
  const model = type === "llm_judge" && parsed?.success
    ? judgeModelId((cfg as { model: "flash" | "pro" }).model, { model: process.env.JUDGE_MODEL ?? "gemini-2.5-flash" })
    : null;
  return sha256(stableStringify({ type, config: cfg, model }));
}

export function experimentKey(parts: {
  projectId: string; datasetVersionId: string; gitSha?: string; gate: GateConfig;
  evaluatorHashes: Record<string, string>; nonce?: string;
}): string {
  return sha256(stableStringify({ ...parts, gitSha: parts.gitSha ?? null, nonce: parts.nonce ?? null }));
}
