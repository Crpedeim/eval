import { test } from "node:test";
import assert from "node:assert/strict";
import { datasetHash, DatasetVersionInput, GateConfig, stableStringify } from "./config";
import { scoreGate, type CaseOutcome, type RunResults } from "./threshold";

const out = (passed: boolean | null, extra: Partial<CaseOutcome> = {}): CaseOutcome =>
  ({ traceId: "t", appError: false, status: "done", passed, score: passed === null ? null : passed ? 1 : 0, ...extra });

/** results from a compact spec: { caseKey: { evaluator: outcome } } */
function results(spec: Record<string, Record<string, CaseOutcome>>): RunResults {
  return new Map(Object.entries(spec).map(([k, v]) => [k, new Map(Object.entries(v))]));
}
/** n cases where the first `pass` pass evaluator `name` */
function uniform(name: string, n: number, pass: number) {
  return results(Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${String(i).padStart(2, "0")}`, { [name]: out(i < pass, { traceId: `t${i}` }) }])));
}

test("dataset hash ignores case order but not content", () => {
  const a = { key: "a", input: "x" }, b = { key: "b", input: "y", expected: "z" };
  assert.equal(datasetHash([a, b]), datasetHash([b, a]));
  assert.notEqual(datasetHash([a, b]), datasetHash([a, { ...b, expected: "z " }]));
  assert.notEqual(datasetHash([a]), datasetHash([{ ...a, metadata: { k: 1 } }]));
  assert.equal(stableStringify({ b: 1, a: [1, { d: 2, c: 3 }] }), '{"a":[1,{"c":3,"d":2}],"b":1}');
});

test("dataset and gate config validation", () => {
  assert.equal(DatasetVersionInput.safeParse({ name: "qa", cases: [{ key: "a", input: "1" }, { key: "a", input: "2" }] }).success, false);
  assert.equal(DatasetVersionInput.safeParse({ name: "qa", cases: [{ key: "has space", input: "1" }] }).success, false);
  assert.equal(GateConfig.safeParse({ evaluators: [{ name: "j" }] }).success, false, "a rule needs a threshold");
  assert.equal(GateConfig.safeParse({ evaluators: [{ name: "j", minPassRate: 0.8 }, { name: "j", maxDrop: 0.1 }] }).success, false);
  assert.equal(GateConfig.safeParse({ evaluators: [{ name: "j", minPassRate: 0.8, maxDrop: 0.05 }] }).success, true);
});

test("minimum pass rate: pass at the threshold, fail below, no baseline needed", () => {
  const rule = { name: "j", configHash: "h", minPassRate: 0.8 };
  const at = scoreGate([rule], uniform("j", 10, 8), null);
  assert.equal(at.verdict, "pass");
  assert.equal(at.evaluators[0].passRate, 0.8);
  assert.match(at.evaluators[0].baselineNote!, /no baseline/);
  const below = scoreGate([rule], uniform("j", 10, 7), null);
  assert.equal(below.verdict, "fail");
  assert.match(below.summary, /70% is below the minimum 80%/);
});

test("max drop against a comparable baseline, with per-case regressions", () => {
  const rule = { name: "j", configHash: "h", maxDrop: 0.1 };
  const baseline = { id: "base", hashes: { j: "h" }, results: uniform("j", 10, 9) };
  const ok = scoreGate([rule], uniform("j", 10, 8), baseline);
  assert.equal(ok.verdict, "pass", "a 10-point drop is allowed");
  assert.equal(ok.regressions.length, 1);
  const bad = scoreGate([rule], uniform("j", 10, 7), baseline);
  assert.equal(bad.verdict, "fail");
  assert.deepEqual(bad.regressions.map((r) => r.key), ["c07", "c08"]);
  assert.equal(bad.regressions[0].from.traceId, "t7");
  assert.equal(bad.evaluators[0].delta!.toFixed(2), "-0.20");
});

test("a changed evaluator config is never compared with the baseline", () => {
  const rule = { name: "j", configHash: "new", maxDrop: 0.05 };
  const r = scoreGate([rule], uniform("j", 10, 2), { id: "base", hashes: { j: "old" }, results: uniform("j", 10, 10) });
  assert.equal(r.verdict, "pass");
  assert.equal(r.evaluators[0].delta, null);
  assert.match(r.evaluators[0].baselineNote!, /config changed/);
  assert.equal(r.regressions.length, 0);
});

test("app errors count as fails; skipped runs are left out of the rate", () => {
  const r = scoreGate([{ name: "j", configHash: "h", minPassRate: 0.5 }], results({
    a: { j: out(true) }, b: { j: out(true, { appError: true }) }, c: { j: out(null, { status: "skipped" }) },
  }), null);
  assert.equal(r.evaluators[0].judged, 2);
  assert.equal(r.evaluators[0].passed, 1);
  assert.equal(r.evaluators[0].skipped, 1);
  assert.equal(r.evaluators[0].appErrors, 1);
  assert.equal(r.verdict, "pass");
});

test("an evaluation that failed to run makes the gate inconclusive, unless another evaluator failed", () => {
  const rules = [{ name: "j", configHash: "h", minPassRate: 0.5 }, { name: "k", configHash: "h", minPassRate: 0.9 }];
  const spec = (k: boolean) => results({ a: { j: out(null, { status: "failed" }), k: out(k) }, b: { j: out(true), k: out(true) } });
  assert.equal(scoreGate(rules, spec(true), null).verdict, "inconclusive");
  assert.equal(scoreGate(rules, spec(false), null).verdict, "fail");
  const allSkipped = scoreGate([rules[0]], results({ a: { j: out(null, { status: "skipped" }) } }), null);
  assert.equal(allSkipped.evaluators[0].status, "no_data");
  assert.equal(allSkipped.verdict, "inconclusive");
});
