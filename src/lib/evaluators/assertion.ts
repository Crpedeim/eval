import { z } from "zod";
import type { EvaluatorImpl } from "./types";

export const ASSERTION_RULES = ["non_empty", "json_valid", "contains", "regex", "max_length", "citations_valid"] as const;

/** Patterns are user-supplied; keep them short and test at most this much output. */
const MAX_PATTERN = 200;
const MAX_REGEX_INPUT = 20_000;
// A quantified group that itself contains a quantifier, e.g. (a+)+ or (\w*)*: the classic
// catastrophic-backtracking shape. Rejected rather than run on the worker.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/;

export function regexProblem(pattern: string): string | null {
  if (pattern.length > MAX_PATTERN) return `pattern longer than ${MAX_PATTERN} characters`;
  if (NESTED_QUANTIFIER.test(pattern)) return "nested quantifiers like (a+)+ are not allowed";
  try {
    new RegExp(pattern);
    return null;
  } catch (e) {
    return `invalid pattern: ${(e as Error).message}`;
  }
}

export const AssertionConfig = z
  .object({
    rule: z.enum(ASSERTION_RULES),
    value: z.string().max(MAX_PATTERN).optional(),
    limit: z.number().int().positive().optional(),
  })
  .superRefine((c, ctx) => {
    if ((c.rule === "contains" || c.rule === "regex") && !c.value) {
      ctx.addIssue({ code: "custom", path: ["value"], message: `\`${c.rule}\` needs a value` });
    }
    if (c.rule === "regex" && c.value) {
      const problem = regexProblem(c.value);
      if (problem) ctx.addIssue({ code: "custom", path: ["value"], message: problem });
    }
    if (c.rule === "max_length" && !c.limit) {
      ctx.addIssue({ code: "custom", path: ["limit"], message: "`max_length` needs a limit" });
    }
  });

/** Every [n] / [n, m] marker in an answer, valid or not, in order of first appearance. */
export function citedNumbers(answer: string): number[] {
  const out: number[] = [];
  for (const m of answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const part of m[1].split(",")) {
      const v = Number(part.trim());
      if (!out.includes(v)) out.push(v);
    }
  }
  return out;
}

export const assertionEvaluator: EvaluatorImpl<z.infer<typeof AssertionConfig>> = {
  type: "assertion",
  configSchema: AssertionConfig,
  needsRag: (config) => config.rule === "citations_valid",
  callsModel: () => false,

  async run(ctx, config) {
    let passed = false;
    let reasoning = "";

    switch (config.rule) {
      case "non_empty":
        passed = ctx.output.trim().length > 0;
        reasoning = passed ? "output is non-empty" : "output is empty";
        break;

      case "json_valid":
        try {
          JSON.parse(ctx.output);
          passed = true;
          reasoning = "output parses as JSON";
        } catch {
          passed = false;
          reasoning = "output is not valid JSON";
        }
        break;

      case "contains":
        if (!config.value) throw new Error("`contains` requires `value`");
        passed = ctx.output.includes(config.value);
        reasoning = `substring ${passed ? "found" : "not found"}`;
        break;

      case "regex": {
        if (!config.value) throw new Error("`regex` requires `value`");
        const problem = regexProblem(config.value);
        if (problem) throw new Error(problem);
        passed = new RegExp(config.value).test(ctx.output.slice(0, MAX_REGEX_INPUT));
        reasoning = `pattern ${passed ? "matched" : "did not match"}`;
        break;
      }

      case "max_length":
        if (!config.limit) throw new Error("`max_length` requires `limit`");
        passed = ctx.output.length <= config.limit;
        reasoning = `length ${ctx.output.length} vs limit ${config.limit}`;
        break;

      case "citations_valid": {
        const n = ctx.rag?.passages.length ?? 0;
        const cited = citedNumbers(ctx.output);
        const invalid = cited.filter((v) => v < 1 || v > n);
        if (cited.length === 0) {
          reasoning = `the answer cites none of the ${n} retrieved passages (no [n] markers)`;
        } else if (invalid.length > 0) {
          reasoning = `cites ${invalid.map((v) => `[${v}]`).join(", ")}, but only ${n} passages were retrieved`;
        } else {
          passed = true;
          reasoning = `cites ${cited.map((v) => `[${v}]`).join(", ")} of ${n} retrieved passages`;
        }
        break;
      }
    }

    return { score: passed ? 1 : 0, passed, reasoning };
  },
};
