import { test } from "node:test";
import assert from "node:assert/strict";
import { holmAdjust, icc1, mcnemarRegressionP, minimumDetectableEffect, pairedBootstrap, seededRandom, seedFrom } from "./stats";

const close = (a: number, b: number, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("exact McNemar matches hand-computed binomial tails", () => {
  close(mcnemarRegressionP(5, 0), 1 / 32);
  close(mcnemarRegressionP(7, 1), 9 / 256);         // P(X >= 7), X ~ Bin(8, 1/2) = (8 + 1) / 256
  close(mcnemarRegressionP(0, 4), 1);
  close(mcnemarRegressionP(2, 2), 11 / 16);         // P(X >= 2), X ~ Bin(4, 1/2)
  assert.equal(mcnemarRegressionP(0, 0), 1, "no discordant cases: no evidence");
  assert.ok(mcnemarRegressionP(1, 0) === 0.5, "one regression alone proves nothing");
});

test("Holm: step-down adjusted p-values, returned in input order", () => {
  const adj = holmAdjust([0.04, 0.01, 0.03]);
  close(adj[1], 0.03);     // smallest: 3 x 0.01
  close(adj[2], 0.06);     // 2 x 0.03
  close(adj[0], 0.06);     // 1 x 0.04, raised to stay monotone
  assert.deepEqual(holmAdjust([0.2]), [0.2]);
  assert.deepEqual(holmAdjust([0.6, 0.6]), [1, 1]);
});

test("paired bootstrap is deterministic per seed and brackets the mean", () => {
  const diffs = [...Array(30).fill(0), -1, -1, -1, -1, -1, -1, 1, 0, 0, 0];
  const a = pairedBootstrap(diffs, 0.05, seededRandom(seedFrom("exp_1")));
  const b = pairedBootstrap(diffs, 0.05, seededRandom(seedFrom("exp_1")));
  assert.deepEqual(a, b);
  close(a.mean, -5 / 40);
  assert.ok(a.lower < a.mean && a.mean < a.upper);
  assert.ok(a.upper < 0, "six regressions and one improvement in 40: the whole interval is below 0");
  const none = pairedBootstrap(Array(40).fill(0), 0.05, seededRandom(1));
  assert.deepEqual(none, { mean: 0, lower: 0, upper: 0 });
});

test("MDE shrinks with more cases and grows with more noise", () => {
  const mde = (n: number, noise: number) => minimumDetectableEffect({ n, noise, alpha: 0.05, delta: 0.05, rng: seededRandom(7) });
  const small = mde(40, 0.1), big = mde(200, 0.1), noisy = mde(40, 0.4);
  assert.ok(small !== null && big !== null && noisy !== null);
  assert.ok(big! < small!, `${big} < ${small}`);
  assert.ok(noisy! > small!, `${noisy} > ${small}`);
  // With no noise, 40 cases need at least 5 regressions (1/32 < 0.05) to reach p < 0.05.
  assert.ok(mde(40, 0)! >= 5 / 40 - 1e-9);
});

test("ICC(1): 1 when repeats agree and cases differ, negative when it is all noise", () => {
  close(icc1([[1, 1, 1], [0, 0, 0], [1, 1, 1], [0, 0, 0]])!, 1);
  assert.ok(icc1([[1, 0], [0, 1], [1, 0], [0, 1]])! < 0);
  assert.equal(icc1([[1, 1], [1, 1]]), null, "no variance at all");
  assert.equal(icc1([[1]]), null);
});
