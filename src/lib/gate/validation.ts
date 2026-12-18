/**
 * Validation harness: simulate gate decisions from a measured noise model.
 *
 * The noise model is each case's pass probability per evaluator, measured by judging the same
 * answer K times (scripts/validation/collect.ts). A simulated run draws one verdict per case and
 * evaluator from it. Four gates decide each simulated comparison, with the production code where
 * it exists:
 *
 * - threshold:    Phase 1's rule (thresholdGate, computed inside pairedGate): fail if a pass rate dropped by more than delta.
 * - unpaired:     a one-sided Fisher exact test on the two pass counts, as if the runs were
 *                 independent samples; Holm across evaluators (with the same Tarone restriction)
 *                 and the same "drop ≥ delta" requirement as the paired gate.
 * - paired:       the production paired gate (pairedGate, regression mode).
 * - paired+cache: the paired gate, where an answer that didn't change keeps the baseline's
 *                 verdict (a judge-cache hit) instead of being judged again.
 *
 * Floors (minPassRate) are left out: they don't compare runs, and would add failures that have
 * nothing to do with the comparison being validated.
 */
import type { CaseOutcome, RunResults } from "./outcomes";
import { pairedGate } from "./paired";
import { holmAdjust } from "./stats";

/** case key -> evaluator name -> pass probability (0..1), from K judgments of one answer. */
export type NoiseModel = { evaluators: string[]; p: Map<string, Map<string, number>> };
export type GateName = "threshold" | "unpaired" | "paired" | "paired+cache";
export const GATES: GateName[] = ["threshold", "unpaired", "paired", "paired+cache"];

type Collected = { cases: Record<string, Record<string, ({ passed: boolean } | { skipped: string })[]>> };

/** Pass probabilities from collected judgments; skipped judgments are left out. */
export function noiseModel(data: Collected): NoiseModel {
  const p = new Map<string, Map<string, number>>();
  const names = new Set<string>();
  for (const [key, byEval] of Object.entries(data.cases)) {
    const m = new Map<string, number>();
    for (const [name, vs] of Object.entries(byEval)) {
      const judged = vs.filter((v): v is { passed: boolean } => "passed" in v);
      if (!judged.length) continue;
      m.set(name, judged.filter((v) => v.passed).length / judged.length);
      names.add(name);
    }
    p.set(key, m);
  }
  return { evaluators: [...names], p };
}

const outcome = (passed: boolean): CaseOutcome => ({ traceId: "", appError: false, status: "done", passed, score: passed ? 1 : 0 });

/** Draw one run: a verdict per case and evaluator from the given probabilities. */
export function drawRun(probs: Map<string, Map<string, number>>, rng: () => number): Map<string, Map<string, boolean>> {
  const run = new Map<string, Map<string, boolean>>();
  for (const [key, m] of probs) {
    const v = new Map<string, boolean>();
    for (const [name, q] of m) v.set(name, rng() < q);
    run.set(key, v);
  }
  return run;
}

const toResults = (run: Map<string, Map<string, boolean>>): RunResults =>
  new Map([...run].map(([k, m]) => [k, new Map([...m].map(([n, v]) => [n, [outcome(v)]]))]));

function logChoose(n: number, k: number) {
  let s = 0;
  for (let j = 1; j <= k; j++) s += Math.log(n - k + j) - Math.log(j);
  return s;
}

/**
 * One-sided Fisher exact test that the candidate's pass rate is lower: passes b of nb vs c of nc.
 * p = P(X ≤ c) for X the candidate's passes under the hypergeometric null. Also returns the
 * smallest p attainable with these margins (for Tarone's restriction).
 */
export function fisherLowerP(b: number, nb: number, c: number, nc: number): { p: number; minP: number } {
  const total = b + c, N = nb + nc;
  const lo = Math.max(0, total - nb);
  const pmf = (x: number) => Math.exp(logChoose(nc, x) + logChoose(nb, total - x) - logChoose(N, total));
  let p = 0;
  for (let x = lo; x <= c; x++) p += pmf(x);
  return { p: Math.min(1, p), minP: pmf(lo) };
}

export type Decision = Record<GateName, boolean>;

/**
 * Decide one simulated comparison with each gate. `cachedCandidate` is the candidate when
 * unchanged answers reuse the baseline's verdicts.
 */
export function decide(
  evaluators: string[], baseline: Map<string, Map<string, boolean>>, candidate: Map<string, Map<string, boolean>>,
  cachedCandidate: Map<string, Map<string, boolean>>, opts: { alpha: number; delta: number },
): Decision {
  const rules = evaluators.map((name) => ({ name, configHash: "h" }));
  const hashes = Object.fromEntries(evaluators.map((n) => [n, "h"]));
  const base = { id: "b", hashes, results: toResults(baseline) };
  const gateOpts = { mode: "regression" as const, alpha: opts.alpha, delta: opts.delta, seed: "sim", onDefaultBranch: false, verdictOnly: true };

  const paired = pairedGate(rules, toResults(candidate), base, gateOpts);
  const pairedCache = pairedGate(rules, toResults(cachedCandidate), base, gateOpts);

  // Unpaired: the same evidence rule, but on two pass counts as if from independent samples.
  const tests = evaluators.map((name) => {
    let b = 0, c = 0, n = 0;
    for (const [key, m] of baseline) {
      const bv = m.get(name), cv = candidate.get(key)?.get(name);
      if (bv === undefined || cv === undefined) continue;
      n++; if (bv) b++; if (cv) c++;
    }
    return { n, drop: n ? (b - c) / n : 0, ...fisherLowerP(b, n, c, n) };
  });
  const family = tests.filter((t) => t.minP < opts.alpha);
  const adj = holmAdjust(family.map((t) => t.p));
  const unpaired = family.some((t, k) => adj[k] < opts.alpha && t.drop >= opts.delta - 1e-9);

  return {
    threshold: paired.thresholdVerdict === "fail",
    unpaired,
    paired: paired.verdict === "fail",
    "paired+cache": pairedCache.verdict === "fail",
  };
}

/** Resample n cases with replacement (renamed so repeats stay distinct), or all of them in order. */
export function sampleCases(keys: string[], n: number, rng: () => number): [string, string][] {
  if (n === keys.length) return keys.map((k) => [k, k]);
  return Array.from({ length: n }, (_, i) => [`${keys[Math.floor(rng() * keys.length)]}`, `s${i}`] as [string, string]);
}

/**
 * One simulated comparison. The baseline's answers are `base`; the candidate changes the
 * answers of the cases in `changed` to `changedTo` (a probability map per case) and keeps the
 * rest. Unchanged answers are judged again (no cache) or keep the baseline's verdict (cache).
 */
export function simulate(
  base: NoiseModel, cases: [string, string][], changed: Set<string>,
  changedTo: (sourceKey: string) => Map<string, number>, rng: () => number, opts: { alpha: number; delta: number },
): Decision {
  const pb = new Map<string, Map<string, number>>(), pc = new Map<string, Map<string, number>>();
  for (const [src, name] of cases) {
    pb.set(name, base.p.get(src)!);
    pc.set(name, changed.has(name) ? changedTo(src) : base.p.get(src)!);
  }
  const baseline = drawRun(pb, rng);
  const candidate = drawRun(pc, rng);
  const cached = new Map([...candidate].map(([k, m]) => [k, changed.has(k) ? m : baseline.get(k)!]));
  return decide(base.evaluators, baseline, candidate, cached, opts);
}

/** Wilson 95% interval for k successes in n trials. */
export function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.959964, ph = k / n, d = 1 + (z * z) / n;
  const c = ph + (z * z) / (2 * n), h = z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - h) / d), Math.min(1, (c + h) / d)];
}
