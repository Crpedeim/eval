import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeCacheKey } from "./judge-cache";
import { llmJudgeEvaluator, JudgeConfig } from "./evaluators/llm-judge";

test("cache key: same inputs, same key; any change in config hash, material or sample changes it", () => {
  const k = judgeCacheKey("cfg", { system: "s", prompt: "p" }, 0);
  assert.equal(k, judgeCacheKey("cfg", { prompt: "p", system: "s" }, 0), "key order doesn't matter");
  assert.notEqual(k, judgeCacheKey("cfg2", { system: "s", prompt: "p" }, 0));
  assert.notEqual(k, judgeCacheKey("cfg", { system: "s", prompt: "p " }, 0));
  assert.notEqual(k, judgeCacheKey("cfg", { system: "s", prompt: "p" }, 1));
  assert.match(k, /^[0-9a-f]{64}$/);
});

test("judge cache material is what the judge sees: the reference counts, gate bookkeeping doesn't", () => {
  const config = JudgeConfig.parse({ rubric: "Is it right?" });
  const ctx = (metadata: unknown, output = "42") => ({ input: "q", output, model: "m", metadata });
  const m = (c: ReturnType<typeof ctx>) => JSON.stringify(llmJudgeEvaluator.cacheMaterial!(c, config));
  assert.equal(m(ctx({ reference: "42", caseKey: "a" })), m(ctx({ reference: "42", caseKey: "b", repeat: 2 })));
  assert.notEqual(m(ctx({ reference: "42" })), m(ctx({ reference: "41" })));
  assert.notEqual(m(ctx({ reference: "42" })), m(ctx({ reference: "42" }, "43")));
});
