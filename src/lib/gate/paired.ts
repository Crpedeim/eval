/**
 * The paired statistical gate. Baseline and candidate answered the same cases, so each case
 * is compared with itself:
 *
 * - McNemar (exact, one-sided) on the discordant cases says whether a drop is real.
 * - A paired bootstrap over cases gives the size of the change, as an interval.
 * - "regression" mode fails only on a significant (Holm-adjusted across evaluators) AND
 *   meaningful (≥ delta) drop: it bounds false alarms.
 * - "noninferiority" mode passes only if the bootstrap lower bound is above −delta for every
 *   evaluator: an intersection–union test, valid at alpha with no correction. It bounds missed
 *   regressions.
 *
 * The same three evaluators need Holm in one mode and no correction in the other: "fail if
 * any regressed" is a union of rejections (each extra test is another chance of a false
 * alarm), while "pass only if all are non-inferior" requires every test to succeed, which is
 * already conservative.
 *
 * Every evaluator also keeps its absolute floor (minPassRate), and the report includes the
 * minimum detectable effect, so a pass on an underpowered gate isn't mistaken for evidence of
 * no regression.
 */
import { aggregate, byCase, caseChanges, passRate, pct, type CaseChange, type RunResults } from "./outcomes";
import { holmAdjust, icc1, mcnemarRegressionP, minimumDetectableEffect, pairedBootstrap, seededRandom, seedFrom } from "./stats";
import { baselineNote, thresholdGate, type Baseline } from "./threshold";

export type GateMode = "regression" | "noninferiority";
export type PairedRule = { name: string; configHash: string; minPassRate?: number; delta?: number };
export type PairedOptions = {
  mode: GateMode; alpha: number; delta: number;
  /** Seeds the bootstrap and MDE simulation, so a verdict can be recomputed exactly. */
  seed: string;
  /** A default-branch run with nothing to compare against may still pass on its floors. */
  onDefaultBranch: boolean;
  /**
   * Skip the bootstrap interval and the MDE simulation (the validation harness runs the gate
   * tens of thousands of times). The regression-mode verdict doesn't use either; the
   * non-inferiority verdict needs the interval, so it can't be combined with this.
   */
  verdictOnly?: boolean;
};

export type PairedComparison = {
  /** Cases with a verdict in both runs. */
  n: number;
  /** Discordant cases: pass → fail, and fail → pass (by majority across repeats). */
  regressions: number;
  improvements: number;
  /** Mean per-case change in pass share (candidate − baseline), pass-rate units. */
  meanDiff: number;
  /** Paired-bootstrap percentiles (alpha, 1 − alpha). */
  lower: number;
  upper: number;
  /** Exact one-sided McNemar p for a regression, and Holm-adjusted across the gate (regression mode);
   *  1 when too few cases changed for any result to be significant (left out of the family). */
  p: number;
  pAdjusted: number | null;
  /** Smallest drop this comparison would catch 80% of the time, from the observed noise. */
  mde: number | null;
};

export type EvaluatorResult = {
  name: string;
  status: "pass" | "fail" | "error" | "no_data" | "no_baseline";
  passRate: number | null; passed: number; judged: number; skipped: number; errored: number; appErrors: number;
  minPassRate: number | null;
  /** The practical margin used for this evaluator. */
  delta: number;
  baselinePassRate: number | null;
  baselineNote: string | null;
  paired: PairedComparison | null;
  /** With repeats: share of cases whose repeats all agreed, and ICC(1) of the votes. */
  repeatAgreement: number | null;
  icc: number | null;
  reasons: string[];
};

export type GateStats = {
  version: 2;
  mode: GateMode; alpha: number; delta: number;
  verdict: "pass" | "fail" | "inconclusive";
  summary: string;
  cases: number;
  baselineId: string | null;
  evaluators: EvaluatorResult[];
  regressions: CaseChange[];
  improvements: CaseChange[];
  /** What the Phase 1 rule (fixed drop of delta) would have said, for comparison. */
  thresholdVerdict: "pass" | "fail" | "inconclusive";
};

const EPS = 1e-9;
const f2 = (x: number) => (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(2);

function repeatStats(results: RunResults, name: string) {
  const groups = [...results.values()].map((m) => aggregate(m.get(name)).votes).filter((v) => v.length >= 2);
  if (!groups.length) return { repeatAgreement: null, icc: null };
  const agree = groups.filter((v) => v.every((x) => x === v[0])).length / groups.length;
  return { repeatAgreement: agree, icc: icc1(groups) };
}

function compare(candidate: RunResults, baseline: RunResults, name: string, alpha: number, delta: number, rng: () => number, verdictOnly = false) {
  let r = 0, i = 0;
  const diffs: number[] = [];
  for (const [key, byEval] of candidate) {
    const c = aggregate(byEval.get(name)), b = aggregate(baseline.get(key)?.get(name));
    const decided = (a: typeof c) => a.verdict === "pass" || a.verdict === "fail";
    if (!decided(c) || !decided(b)) continue;
    diffs.push(c.passShare! - b.passShare!);
    if (b.verdict === "pass" && c.verdict === "fail") r++;
    if (b.verdict === "fail" && c.verdict === "pass") i++;
  }
  const mean = diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : 0;
  const boot = verdictOnly ? { mean, lower: NaN, upper: NaN } : pairedBootstrap(diffs, alpha, rng);
  const n = diffs.length;
  // Noise proxy: improvements are what noise alone produces in the other direction, so the
  // noise discordance rate is about 2i/n. Phase 4 replaces this with measured A/A noise.
  const mde = verdictOnly ? null : minimumDetectableEffect({ n, noise: n ? (2 * i) / n : 0, alpha, delta, rng });
  return { n, regressions: r, improvements: i, meanDiff: boot.mean, lower: boot.lower, upper: boot.upper, p: mcnemarRegressionP(r, i), pAdjusted: null, mde } as PairedComparison;
}

export function pairedGate(rules: PairedRule[], candidate: RunResults, baseline: Baseline | null, opts: PairedOptions): GateStats {
  if (opts.verdictOnly && opts.mode === "noninferiority") throw new Error("verdictOnly can't decide non-inferiority (it needs the interval)");
  const rng = seededRandom(seedFrom(opts.seed));
  const regressions: CaseChange[] = [], improvements: CaseChange[] = [];

  const evaluators: EvaluatorResult[] = rules.map((rule) => {
    const delta = rule.delta ?? opts.delta;
    const c = passRate(candidate, rule.name);
    const note = baselineNote(baseline, rule.name, rule.configHash);
    const b = note === null ? passRate(baseline!.results, rule.name) : null;
    const paired = note === null ? compare(candidate, baseline!.results, rule.name, opts.alpha, delta, rng, opts.verdictOnly) : null;
    if (note === null) {
      const ch = caseChanges(candidate, baseline!.results, rule.name);
      regressions.push(...ch.regressions);
      improvements.push(...ch.improvements);
    }
    return {
      name: rule.name, status: "pass", ...c, minPassRate: rule.minPassRate ?? null, delta,
      baselinePassRate: b?.passRate ?? null, baselineNote: note, paired, ...repeatStats(candidate, rule.name), reasons: [],
    };
  });

  // Holm across the evaluators that have a comparison (regression mode only), after Tarone's
  // restriction: with m discordant cases the smallest possible p is 0.5^m, so a test with
  // 0.5^m ≥ alpha can never reject and is left out of the family instead of diluting it
  // (an assertion that never changes would otherwise cost every other evaluator power).
  // Valid because m is fixed under McNemar's conditional null.
  const family = evaluators.filter((e) => e.paired && 0.5 ** (e.paired.regressions + e.paired.improvements) < opts.alpha);
  if (opts.mode === "regression") {
    for (const e of evaluators) if (e.paired) e.paired.pAdjusted = 1;
    holmAdjust(family.map((e) => e.paired!.p)).forEach((p, k) => { family[k].paired!.pAdjusted = p; });
  }

  for (const e of evaluators) {
    if (e.errored > 0) {
      e.status = "error";
      e.reasons.push(`${e.errored} case${e.errored === 1 ? "" : "s"} had an evaluation that failed to run`);
      continue;
    }
    if (e.passRate === null) {
      e.status = "no_data";
      e.reasons.push(`no case got a verdict (${e.skipped} skipped)`);
      continue;
    }
    if (e.minPassRate !== null && e.passRate < e.minPassRate - EPS) {
      e.status = "fail";
      e.reasons.push(`pass rate ${pct(e.passRate)} is below the minimum ${pct(e.minPassRate)}`);
    }
    const p = e.paired;
    if (!p) {
      // Nothing to compare with. A default-branch run may pass on its floors (that is how the
      // first baseline is made); a PR in non-inferiority mode can't show it is not worse.
      if (opts.mode === "noninferiority" && !opts.onDefaultBranch && e.status !== "fail") {
        e.status = "no_baseline";
        e.reasons.push(`non-inferiority needs a comparable baseline: ${e.baselineNote}`);
      }
      continue;
    }
    if (opts.mode === "regression") {
      if (p.pAdjusted! < opts.alpha && p.meanDiff <= -e.delta + EPS) {
        e.status = "fail";
        e.reasons.push(`significant drop: ${p.regressions} regressed vs ${p.improvements} improved, p = ${p.pAdjusted!.toPrecision(2)} (Holm) < ${opts.alpha}, change ${f2(p.meanDiff)} ≤ −${e.delta.toFixed(2)}`);
      }
    } else if (!(p.lower > -e.delta + EPS)) {
      e.status = "fail";
      e.reasons.push(`not shown non-inferior: the ${pct(1 - opts.alpha)} lower bound of the change is ${f2(p.lower)}, not above −${e.delta.toFixed(2)}`);
    }
  }

  const failed = evaluators.filter((e) => e.status === "fail");
  const unsure = evaluators.filter((e) => e.status === "error" || e.status === "no_data" || e.status === "no_baseline");
  const verdict = failed.length ? "fail" : unsure.length ? "inconclusive" : "pass";
  const summary = verdict === "fail"
    ? `${failed.map((e) => e.name).join(", ")} failed: ${failed.flatMap((e) => e.reasons).join("; ")}`
    : verdict === "inconclusive"
      ? `could not decide: ${unsure.map((e) => `${e.name} (${e.reasons.join("; ")})`).join(", ")}`
      : opts.mode === "regression"
        ? `no significant regression on ${evaluators.length} evaluator${evaluators.length === 1 ? "" : "s"}`
        : `non-inferior on all ${evaluators.length} evaluator${evaluators.length === 1 ? "" : "s"}`;

  const threshold = thresholdGate(rules.map((r) => ({ name: r.name, configHash: r.configHash, minPassRate: r.minPassRate, maxDrop: r.delta ?? opts.delta })), candidate, baseline);
  return {
    version: 2, mode: opts.mode, alpha: opts.alpha, delta: opts.delta,
    verdict, summary, cases: candidate.size, baselineId: baseline?.id ?? null, evaluators,
    regressions: regressions.sort(byCase), improvements: improvements.sort(byCase),
    thresholdVerdict: threshold.verdict,
  };
}
