import { test } from "node:test";
import assert from "node:assert/strict";
import { datasetHash, DatasetVersionInput, ExperimentInput, GateConfig, stableStringify } from "./config";
import { aggregate, type CaseOutcome, type RunResults } from "./outcomes";
import { pairedGate, type PairedOptions } from "./paired";
import { thresholdGate } from "./threshold";

const out = (passed: boolean | null, extra: Partial<CaseOutcome> = {}): CaseOutcome =>
  ({ traceId: "t", appError: false, status: "done", passed, score: passed === null ? null : passed ? 1 : 0, ...extra });

/** results from a compact spec: { caseKey: { evaluator: outcome | outcomes per repeat } } */
function results(spec: Record<string, Record<string, CaseOutcome | CaseOutcome[]>>): RunResults {
  return new Map(Object.entries(spec).map(([k, v]) => [k, new Map(Object.entries(v).map(([n, o]) => [n, Array.isArray(o) ? o : [o]]))]));
}
const close = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-12, msg ?? `${a} != ${b}`);
const key = (i: number) => `c${String(i).padStart(3, "0")}`;
/** n cases for evaluator `name`; `pass(i)` says whether case i passes. */
function run(name: string, n: number, pass: (i: number) => boolean) {
  return results(Object.fromEntries(Array.from({ length: n }, (_, i) => [key(i), { [name]: out(pass(i), { traceId: `t${i}` }) }])));
}
/** Merge per-evaluator runs over the same cases. */
function merge(...runs: RunResults[]): RunResults {
  const m: RunResults = new Map();
  for (const r of runs) for (const [k, byEval] of r) m.set(k, new Map([...(m.get(k) ?? []), ...byEval]));
  return m;
}
const REG: PairedOptions = { mode: "regression", alpha: 0.05, delta: 0.05, seed: "exp", onDefaultBranch: false };
const NI: PairedOptions = { ...REG, mode: "noninferiority" };
const base = (results: RunResults, names = ["j"]) => ({ id: "base", hashes: Object.fromEntries(names.map((n) => [n, "h"])), results });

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
  assert.equal(GateConfig.safeParse({ evaluators: [{ name: "j", minPassRate: 0.8 }, { name: "j" }] }).success, false, "listed twice");
  assert.equal(GateConfig.safeParse({ evaluators: [{ name: "j", delta: 0.1, maxDrop: 0.1 }] }).success, false, "delta or maxDrop, not both");
  const g = GateConfig.parse({ evaluators: [{ name: "j" }] });
  assert.deepEqual([g.mode, g.alpha, g.delta], ["regression", 0.05, 0.05], "defaults");
  const ex = (repeats: unknown) => ExperimentInput.safeParse({ datasetVersionId: "v", gate: g, repeats });
  assert.equal(ex(undefined).success && ex(undefined).data!.repeats, 1);
  assert.equal(ex(3).success, true);
  assert.equal(ex(2).success, false, "even: no majority");
  assert.equal(ex(7).success, false);
});

test("repeats: majority per case; an app error is a failed vote; a failed evaluation makes the case errored", () => {
  assert.equal(aggregate([out(true), out(false), out(true)]).verdict, "pass");
  assert.equal(aggregate([out(true), out(false), out(true, { appError: true })]).verdict, "fail");
  assert.equal(aggregate([out(true), out(null, { status: "skipped" }), out(false)]).verdict, "fail", "a tie counts as fail");
  assert.equal(aggregate([out(true), out(null, { status: "failed" }), out(true)]).verdict, "errored");
  assert.equal(aggregate([out(null, { status: "skipped" })]).verdict, "skipped");
  assert.equal(aggregate([out(true), out(false), out(true)]).passShare!.toFixed(3), "0.667");
});

test("regression mode: 3 of 40 cases flipping is judge noise, not a regression; the fixed threshold fires anyway", () => {
  const b = base(run("j", 40, () => true));
  const r = pairedGate([{ name: "j", configHash: "h" }], run("j", 40, (i) => i >= 3), b, REG);
  const e = r.evaluators[0];
  assert.equal(e.paired!.regressions, 3);
  close(e.paired!.p, 1 / 8, "exact McNemar: P(X ≥ 3), X ~ Bin(3, 1/2)");
  assert.equal(r.verdict, "pass");
  assert.equal(r.thresholdVerdict, "fail", "Phase 1's rule: a 7.5-point drop exceeds 5 points");
  assert.deepEqual(r.regressions.map((x) => x.key), ["c000", "c001", "c002"], "still named, for the reviewer");
});

test("regression mode: a large one-sided drop fails with p and interval", () => {
  const r = pairedGate([{ name: "j", configHash: "h" }], run("j", 40, (i) => i >= 8), base(run("j", 40, () => true)), REG);
  const p = r.evaluators[0].paired!;
  close(p.p, 1 / 256);
  close(p.meanDiff, -0.2);
  assert.ok(p.upper < 0 && p.lower < p.meanDiff);
  assert.equal(r.verdict, "fail");
  assert.match(r.summary, /significant drop: 8 regressed vs 0 improved/);
});

test("regression mode: significant but smaller than delta is not a failure", () => {
  // 200 cases, 8 regressions: p = 1/256, but the drop is 4 points < delta 5 points.
  const r = pairedGate([{ name: "j", configHash: "h" }], run("j", 200, (i) => i >= 8), base(run("j", 200, () => true)), REG);
  assert.ok(r.evaluators[0].paired!.p < 0.05);
  assert.equal(r.verdict, "pass");
  const strict = pairedGate([{ name: "j", configHash: "h", delta: 0.02 }], run("j", 200, (i) => i >= 8), base(run("j", 200, () => true)), REG);
  assert.equal(strict.verdict, "fail", "a per-evaluator delta overrides the gate's");
});

test("regression mode: Holm correction across evaluators", () => {
  // 5 of 40 regress: p = 1/32 ≈ 0.031 < 0.05 alone, but Holm doubles the smallest of two.
  const cand = (n: string) => run(n, 40, (i) => i >= 5), all = (n: string) => run(n, 40, () => true);
  const one = pairedGate([{ name: "j", configHash: "h" }], cand("j"), base(all("j")), REG);
  assert.equal(one.verdict, "fail");
  const two = pairedGate([{ name: "j", configHash: "h" }, { name: "k", configHash: "h" }], merge(cand("j"), cand("k")), base(merge(all("j"), all("k")), ["j", "k"]), REG);
  close(two.evaluators[0].paired!.pAdjusted!, 1 / 16);
  assert.equal(two.verdict, "pass");
  // Tarone: an evaluator with no changed case can never be significant, so it doesn't dilute the family.
  const steady = pairedGate([{ name: "j", configHash: "h" }, { name: "k", configHash: "h" }], merge(cand("j"), all("k")), base(merge(all("j"), all("k")), ["j", "k"]), REG);
  close(steady.evaluators[0].paired!.pAdjusted!, 1 / 32);
  assert.equal(steady.evaluators[1].paired!.pAdjusted, 1);
  assert.equal(steady.verdict, "fail");
});

test("non-inferiority: identical runs pass; one regression in 40 is not enough evidence of no harm", () => {
  const all = run("j", 40, () => true);
  assert.equal(pairedGate([{ name: "j", configHash: "h" }], all, base(all), NI).verdict, "pass");
  const one = pairedGate([{ name: "j", configHash: "h" }], run("j", 40, (i) => i >= 1), base(all), NI);
  assert.equal(one.verdict, "fail");
  assert.match(one.summary, /not shown non-inferior: the 95% lower bound/);
  const big = pairedGate([{ name: "j", configHash: "h" }], run("j", 400, (i) => i >= 1), base(run("j", 400, () => true)), NI);
  assert.equal(big.verdict, "pass", "with 400 cases one flip is well inside the margin");
});

test("no comparable baseline: regression mode and default-branch runs decide on floors; a PR in non-inferiority is inconclusive", () => {
  const cand = run("j", 10, (i) => i < 8);
  const rule = [{ name: "j", configHash: "h", minPassRate: 0.8 }];
  assert.equal(pairedGate(rule, cand, null, REG).verdict, "pass");
  assert.equal(pairedGate([{ ...rule[0], minPassRate: 0.9 }], cand, null, REG).verdict, "fail");
  assert.equal(pairedGate(rule, cand, null, NI).verdict, "inconclusive");
  assert.equal(pairedGate(rule, cand, null, { ...NI, onDefaultBranch: true }).verdict, "pass");
  const changed = pairedGate([{ name: "j", configHash: "new" }], run("j", 10, () => false), base(run("j", 10, () => true)), REG);
  assert.equal(changed.evaluators[0].paired, null);
  assert.match(changed.evaluators[0].baselineNote!, /config changed/);
});

test("app errors count as fails, skipped runs are left out, failed evaluations make it inconclusive", () => {
  const r = pairedGate([{ name: "j", configHash: "h", minPassRate: 0.5 }], results({
    a: { j: out(true) }, b: { j: out(true, { appError: true }) }, c: { j: out(null, { status: "skipped" }) },
  }), null, REG);
  assert.deepEqual([r.evaluators[0].judged, r.evaluators[0].passed, r.evaluators[0].skipped, r.evaluators[0].appErrors], [2, 1, 1, 1]);
  assert.equal(r.verdict, "pass");
  const rules = [{ name: "j", configHash: "h" }, { name: "k", configHash: "h", minPassRate: 0.9 }];
  const spec = (k: boolean) => results({ a: { j: out(null, { status: "failed" }), k: out(k) }, b: { j: out(true), k: out(true) } });
  assert.equal(pairedGate(rules, spec(true), null, REG).verdict, "inconclusive");
  assert.equal(pairedGate(rules, spec(false), null, REG).verdict, "fail", "fail wins over inconclusive");
});

test("repeats: comparison uses each case's majority; agreement and ICC are reported; same seed, same stats", () => {
  // 10 cases x 3 repeats: cases 0-1 flip to 1-of-3 (fail), case 2 has one noisy repeat (still pass).
  const votes = (i: number): boolean[] => (i < 2 ? [true, false, false] : i === 2 ? [true, false, true] : [true, true, true]);
  const cand = results(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [key(i), { j: votes(i).map((v) => out(v)) }])));
  const opts = { ...REG, seed: "x" };
  const r = pairedGate([{ name: "j", configHash: "h" }], cand, base(run("j", 10, () => true)), opts);
  const e = r.evaluators[0];
  assert.equal(e.paired!.regressions, 2);
  assert.equal(e.passed, 8);
  assert.equal(e.repeatAgreement, 0.7);
  assert.ok(e.icc !== null && e.icc > 0);
  assert.deepEqual(pairedGate([{ name: "j", configHash: "h" }], cand, base(run("j", 10, () => true)), opts), r);
});

test("the Phase 1 threshold rule still works on its own", () => {
  const b = base(run("j", 10, (i) => i < 9));
  const r = thresholdGate([{ name: "j", configHash: "h", maxDrop: 0.1 }], run("j", 10, (i) => i < 7), b);
  assert.equal(r.verdict, "fail");
  assert.deepEqual(r.regressions.map((x) => x.key), ["c007", "c008"]);
  assert.equal(r.evaluators[0].delta!.toFixed(2), "-0.20");
});
