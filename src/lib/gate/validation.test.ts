import { test } from "node:test";
import assert from "node:assert/strict";
import { seededRandom } from "./stats";
import { decide, fisherLowerP, noiseModel, sampleCases, simulate, wilson } from "./validation";

function lc(n: number, k: number) { let s = 0; for (let j = 1; j <= k; j++) s += Math.log(n - k + j) - Math.log(j); return s; }
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("one-sided Fisher exact matches the hypergeometric by hand", () => {
  // 10/10 vs 5/10: P(X ≤ 5) = C(10,5)·C(10,10) / C(20,15) = 252 / 15504.
  const r = fisherLowerP(10, 10, 5, 10);
  close(r.p, 252 / 15504);
  close(r.minP, 252 / 15504);
  close(fisherLowerP(10, 10, 10, 10).p, 1);
  // 5/10 vs 6/10 (candidate higher): P(X ≤ 6), X ~ Hypergeometric(20, 11, 10) = 1 − P(X ≥ 7).
  close(fisherLowerP(5, 10, 6, 10).p, 1 - [7, 8, 9, 10].reduce((s, x) => s + Math.exp(lc(10, x) + lc(10, 11 - x) - lc(20, 11)), 0));
});

test("noise model: share of passing judgments, skips left out", () => {
  const m = noiseModel({ cases: { a: { j: [{ passed: true }, { passed: false }, { skipped: "x" }, { passed: true }], k: [{ skipped: "x" }] } } });
  close(m.p.get("a")!.get("j")!, 2 / 3);
  assert.equal(m.p.get("a")!.has("k"), false);
  assert.deepEqual(m.evaluators, ["j"]);
});

test("identical runs never fail any gate; a large drop fails all of them", () => {
  const run = (pass: (i: number) => boolean) => new Map(Array.from({ length: 40 }, (_, i) => [`c${i}`, new Map([["j", pass(i)]])]));
  const same = decide(["j"], run(() => true), run(() => true), run(() => true), { alpha: 0.05, delta: 0.05 });
  assert.deepEqual(same, { threshold: false, unpaired: false, paired: false, "paired+cache": false });
  const drop = decide(["j"], run(() => true), run((i) => i >= 12), run((i) => i >= 12), { alpha: 0.05, delta: 0.05 });
  assert.deepEqual(drop, { threshold: true, unpaired: true, paired: true, "paired+cache": true });
});

test("simulation is deterministic per seed; with the cache an A/A comparison is concordant", () => {
  const model = noiseModel({ cases: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`c${i}`, { j: [{ passed: true }, { passed: i % 3 !== 0 }] }])) });
  const keys = [...model.p.keys()];
  const run = (seed: number) => {
    const rng = seededRandom(seed);
    return Array.from({ length: 200 }, () => simulate(model, sampleCases(keys, 40, rng), new Set(), () => new Map(), rng, { alpha: 0.05, delta: 0.05 }));
  };
  assert.deepEqual(run(3), run(3));
  assert.ok(run(3).every((d) => !d["paired+cache"]), "nothing changed and nothing is re-judged");
  assert.ok(run(3).some((d) => d.threshold), "judge noise alone trips the fixed threshold sometimes");
});

test("Wilson interval", () => {
  const [lo, hi] = wilson(50, 1000);
  assert.ok(lo < 0.05 && hi > 0.05 && lo > 0.035 && hi < 0.067);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});
