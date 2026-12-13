import { test } from "node:test";
import assert from "node:assert/strict";
import { ragContext, formatPassages, MAX_PASSAGE_CHARS } from "./context";
import { assertionEvaluator, AssertionConfig, citedNumbers, regexProblem } from "./assertion";
import { JudgeConfig, judgePrompt, runJudge, contextRelevanceResult, usesRag } from "./llm-judge";
import type { JudgeProvider, JudgeRequest } from "../providers/types";
import { TraceInput } from "../trace-input";
import { computeCostUsd } from "../pricing";

const docs = [
  { content: "Refunds are processed within 5 business days.", source: "billing.md" },
  { content: "Our office is closed on public holidays.", source: "about.md", score: 0.41 },
];

// ---- ragContext ---------------------------------------------------------------------------

test("ragContext reads metadata.documents of retrieval spans, in span order", () => {
  const ctx = ragContext(
    { input: "raw prompt", metadata: { question: "How long do refunds take?" } },
    [
      { kind: "llm", metadata: { documents: [{ content: "ignored: not a retrieval span" }] } },
      { kind: "retrieval", metadata: { documents: docs.slice(0, 1) } },
      { kind: "retrieval", metadata: { documents: docs.slice(1) } },
    ]
  );
  assert.deepEqual(ctx, {
    question: "How long do refunds take?",
    passages: [
      { content: docs[0].content, source: "billing.md" },
      { content: docs[1].content, source: "about.md" },
    ],
  });
});

test("ragContext falls back to metadata.contexts and to the input as the question", () => {
  const ctx = ragContext({ input: "How long do refunds take?", metadata: { contexts: ["a", " ", "b"] } }, []);
  assert.deepEqual(ctx, { question: "How long do refunds take?", passages: [{ content: "a" }, { content: "b" }] });
});

test("ragContext returns null without passages, and clips long ones", () => {
  assert.equal(ragContext({ input: "q", metadata: null }, [{ kind: "retrieval", metadata: { documents: [] } }]), null);
  assert.equal(ragContext({ input: "q", metadata: { contexts: "not an array" } }, []), null);
  const long = ragContext({ input: "q", metadata: { contexts: ["x".repeat(MAX_PASSAGE_CHARS + 50)] } }, []);
  assert.equal(long!.passages[0].content.length, MAX_PASSAGE_CHARS + 1); // + the ellipsis
});

test("passages are numbered the way answers cite them", () => {
  assert.equal(formatPassages([{ content: "A", source: "s.md" }, { content: "B" }]), "[1] (s.md)\nA\n\n[2]\nB");
});

// ---- trace contract -----------------------------------------------------------------------

test("the tracing API validates retrieved documents and contexts", () => {
  const base = { name: "qa", input: "q", output: "a", model: "m" };
  const ok = TraceInput.safeParse({ ...base, spans: [{ name: "search", kind: "retrieval", latencyMs: 5, metadata: { documents: docs } }] });
  assert.ok(ok.success);
  const missingContent = TraceInput.safeParse({ ...base, spans: [{ name: "search", kind: "retrieval", latencyMs: 5, metadata: { documents: [{ text: "x" }] } }] });
  assert.ok(!missingContent.success);
  assert.equal(missingContent.error.issues[0].path.join("."), "spans.0.metadata.documents");
  const tooMany = TraceInput.safeParse({ ...base, metadata: { contexts: Array.from({ length: 21 }, () => "c") } });
  assert.ok(!tooMany.success);
  // documents on a non-retrieval span are free-form metadata, as before
  assert.ok(TraceInput.safeParse({ ...base, spans: [{ name: "x", latencyMs: 1, metadata: { documents: "anything" } }] }).success);
});

// ---- citations_valid ----------------------------------------------------------------------

const rag = { question: "q", passages: [{ content: "a" }, { content: "b" }] };
const cite = (output: string) =>
  assertionEvaluator.run({ input: "", output, model: "m", metadata: null, rag }, AssertionConfig.parse({ rule: "citations_valid" }));

test("citations_valid passes when every [n] points at a retrieved passage", async () => {
  const r = await cite("Refunds take 5 days [1], [1, 2].");
  assert.equal(r.passed, true);
  assert.equal(r.reasoning, "cites [1], [2] of 2 retrieved passages");
});

test("citations_valid fails on no citations or out-of-range ones", async () => {
  assert.equal((await cite("No markers here.")).passed, false);
  const r = await cite("See [3] and [0].");
  assert.equal(r.passed, false);
  assert.equal(r.reasoning, "cites [3], [0], but only 2 passages were retrieved");
  assert.deepEqual(citedNumbers("[2][2, 4] [x]"), [2, 4]);
});

// ---- assertion config ---------------------------------------------------------------------

test("assertion configs are validated before they are saved", () => {
  assert.ok(!AssertionConfig.safeParse({ rule: "contains" }).success);
  assert.ok(!AssertionConfig.safeParse({ rule: "max_length" }).success);
  assert.ok(!AssertionConfig.safeParse({ rule: "regex", value: "(a+)+$" }).success);
  assert.ok(!AssertionConfig.safeParse({ rule: "regex", value: "([a-z]*)*" }).success);
  assert.ok(!AssertionConfig.safeParse({ rule: "regex", value: "[" }).success);
  assert.ok(AssertionConfig.safeParse({ rule: "regex", value: "^ticket-\\d+$" }).success);
  assert.equal(regexProblem("(ab)+c"), null);
  assert.equal(assertionEvaluator.needsRag(AssertionConfig.parse({ rule: "citations_valid" })), true);
  assert.equal(assertionEvaluator.needsRag(AssertionConfig.parse({ rule: "non_empty" })), false);
});

// ---- LLM judge ----------------------------------------------------------------------------

test("judge configs default to Flash on the trace's input/output, as before", () => {
  const c = JudgeConfig.parse({ rubric: "Is it polite?" });
  assert.deepEqual(c, { rubric: "Is it polite?", threshold: 0.7, model: "flash", inputs: "io", mode: "rubric" });
  assert.equal(usesRag(c), false);
  assert.equal(usesRag(JudgeConfig.parse({ rubric: "r", mode: "context_relevance" })), true);
  assert.ok(!JudgeConfig.safeParse({ rubric: "  " }).success);
  assert.ok(!JudgeConfig.safeParse({ rubric: "r", model: "ultra" }).success);
});

test("a RAG judge sees the question, numbered passages and the answer", () => {
  const p = judgePrompt(
    { input: "raw", output: "5 days [1]", model: "m", metadata: null, rag: { question: "How long?", passages: [{ content: "5 business days" }] } },
    JudgeConfig.parse({ rubric: "Grounded?", inputs: "rag" })
  );
  assert.equal(p, "RUBRIC:\nGrounded?\n\n---\n\nQUESTION:\nHow long?\n\n---\n\nRETRIEVED PASSAGES:\n[1]\n5 business days\n\n---\n\nANSWER TO EVALUATE:\n5 days [1]");
});

/** A judge that answers with fixed data and records what it was asked. */
function fakeJudge(data: unknown): JudgeProvider & { requests: JudgeRequest[] } {
  const requests: JudgeRequest[] = [];
  return {
    name: "fake",
    model: "gemini-3.8-flash",
    requests,
    async complete(req) {
      requests.push(req);
      return { model: req.model ?? "gemini-3.8-flash", data, usage: { promptTokens: 1000, completionTokens: 50, thoughtsTokens: 150 }, latencyMs: 900 };
    },
  };
}

test("context relevance scores the share of relevant passages and explains the rest", async () => {
  const judge = fakeJudge({
    passages: [
      { n: 1, relevant: true, reason: "states the refund time" },
      { n: 2, relevant: false, reason: "about office hours" },
      { n: 2, relevant: true, reason: "duplicate entry is ignored" },
      { n: 9, relevant: true, reason: "out of range is ignored" },
    ],
  });
  const ctx = { input: "", output: "", model: "m", metadata: null, rag: { question: "q", passages: [{ content: "a" }, { content: "b" }, { content: "c" }] } };
  const r = await runJudge(ctx, JudgeConfig.parse({ rubric: "Useful?", mode: "context_relevance", threshold: 0.5 }), judge);
  assert.equal(r.score, 1 / 3);
  assert.equal(r.passed, false);
  assert.equal(r.reasoning, "1 of 3 retrieved passages are relevant to the question.\n[2] not relevant: about office hours\n[3] not judged (counted as not relevant)");
  assert.equal(r.usage.costUsd, computeCostUsd("gemini-3.8-flash", 1000, 200));
});

test("a Pro judge runs on the Pro model and is billed at its price", async () => {
  const judge = fakeJudge({ reasoning: "fine", score: 0.9 });
  const r = await runJudge({ input: "i", output: "o", model: "m", metadata: null }, JudgeConfig.parse({ rubric: "r", model: "pro" }), judge);
  assert.equal(judge.requests[0].model, "gemini-3.1-pro-preview");
  assert.equal(r.usage.model, "gemini-3.1-pro-preview");
  assert.equal(r.usage.costUsd, computeCostUsd("gemini-3.1-pro-preview", 1000, 200));
  assert.ok(r.usage.costUsd > computeCostUsd("gemini-3.8-flash", 1000, 200));
  assert.equal(r.passed, true);
});

test("contextRelevanceResult with no passages scores 0", () => {
  assert.equal(contextRelevanceResult([], 0).score, 0);
});

test("an input/output judge also sees metadata.reference when the trace has one", () => {
  const p = judgePrompt({ input: "2+2?", output: "4", model: "m", metadata: { reference: "4" } }, JudgeConfig.parse({ rubric: "Correct?" }));
  assert.equal(p, "RUBRIC:\nCorrect?\n\n---\n\nINPUT GIVEN TO THE MODEL:\n2+2?\n\n---\n\nREFERENCE ANSWER:\n4\n\n---\n\nOUTPUT TO EVALUATE:\n4");
});

test("every template's config is valid for its evaluator type", async () => {
  const { TEMPLATES, DEFAULT_PROJECT_EVALUATORS } = await import("./templates");
  const { getEvaluator } = await import(".");
  for (const t of TEMPLATES) {
    const ok = getEvaluator(t.type)!.configSchema.safeParse(t.config).success;
    // blank rubric / empty contains / empty regex are meant to be filled in by the user
    const needsInput = ["blank", "contains", "regex"].includes(t.id);
    assert.equal(ok, !needsInput, t.id);
  }
  assert.deepEqual(DEFAULT_PROJECT_EVALUATORS.map((t) => t.name), ["rag-groundedness", "rag-context-relevance", "rag-answer-relevance", "rag-citations"]);
});
