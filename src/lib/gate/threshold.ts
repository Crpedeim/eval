/**
 * The Phase 1 rule, kept as the naive comparison gate: minimum pass rates, plus "fail if the
 * pass rate dropped by more than maxDrop from the baseline". It no longer decides verdicts
 * (the paired gate in paired.ts does); it is computed alongside so the validation harness can
 * show how often a fixed drop threshold fires on judge noise or misses a real regression.
 */
import { byCase, caseChanges, passRate, pct, type CaseChange, type RunResults } from "./outcomes";

export type ThresholdRule = { name: string; configHash: string; minPassRate?: number; maxDrop?: number };
export type Baseline = { id: string; hashes: Record<string, string>; results: RunResults };

export type ThresholdVerdict = {
  name: string;
  status: "pass" | "fail" | "error" | "no_data";
  passRate: number | null; passed: number; judged: number; skipped: number; errored: number; appErrors: number;
  minPassRate: number | null; maxDrop: number | null;
  baselinePassRate: number | null; delta: number | null; baselineNote: string | null;
  reasons: string[];
};

export type ThresholdStats = {
  verdict: "pass" | "fail" | "inconclusive";
  summary: string;
  cases: number;
  baselineId: string | null;
  evaluators: ThresholdVerdict[];
  regressions: CaseChange[];
  improvements: CaseChange[];
};

const EPS = 1e-9;

/** Why a baseline can't be compared for this evaluator, or null if it can. */
export function baselineNote(baseline: Baseline | null, name: string, configHash: string): string | null {
  if (baseline === null) return "no baseline yet (no passing run of this dataset version on the default branch)";
  if (!(name in baseline.hashes)) return "the baseline did not run this evaluator";
  if (baseline.hashes[name] !== configHash) return "the evaluator's config changed since the baseline, so its scores are not comparable";
  return null;
}

export function thresholdGate(rules: ThresholdRule[], candidate: RunResults, baseline: Baseline | null): ThresholdStats {
  const evaluators: ThresholdVerdict[] = [];
  const regressions: CaseChange[] = [], improvements: CaseChange[] = [];

  for (const rule of rules) {
    const c = passRate(candidate, rule.name);
    const note = baselineNote(baseline, rule.name, rule.configHash);
    const b = note === null ? passRate(baseline!.results, rule.name) : null;
    const delta = b?.passRate != null && c.passRate != null ? c.passRate - b.passRate : null;
    const reasons: string[] = [];
    let status: ThresholdVerdict["status"];
    if (c.errored > 0) {
      status = "error";
      reasons.push(`${c.errored} case${c.errored === 1 ? "" : "s"} had an evaluation that failed to run`);
    } else if (c.passRate === null) {
      status = "no_data";
      reasons.push(`no case got a verdict (${c.skipped} skipped)`);
    } else {
      status = "pass";
      if (rule.minPassRate !== undefined && c.passRate < rule.minPassRate - EPS) {
        status = "fail";
        reasons.push(`pass rate ${pct(c.passRate)} is below the minimum ${pct(rule.minPassRate)}`);
      }
      if (rule.maxDrop !== undefined && delta !== null && delta < -rule.maxDrop - EPS) {
        status = "fail";
        reasons.push(`pass rate dropped ${pct(-delta)} from the baseline's ${pct(b!.passRate!)} (allowed ${pct(rule.maxDrop)})`);
      }
    }
    if (note === null) {
      const ch = caseChanges(candidate, baseline!.results, rule.name);
      regressions.push(...ch.regressions);
      improvements.push(...ch.improvements);
    }
    evaluators.push({
      name: rule.name, status, ...c, minPassRate: rule.minPassRate ?? null, maxDrop: rule.maxDrop ?? null,
      baselinePassRate: b?.passRate ?? null, delta, baselineNote: note, reasons,
    });
  }

  const failed = evaluators.filter((e) => e.status === "fail");
  const unsure = evaluators.filter((e) => e.status === "error" || e.status === "no_data");
  const verdict = failed.length ? "fail" : unsure.length ? "inconclusive" : "pass";
  const summary = verdict === "fail"
    ? `${failed.map((e) => e.name).join(", ")} failed: ${failed.flatMap((e) => e.reasons).join("; ")}`
    : verdict === "inconclusive"
      ? `could not decide: ${unsure.map((e) => `${e.name} (${e.reasons.join("; ")})`).join(", ")}`
      : `all ${evaluators.length} evaluator${evaluators.length === 1 ? "" : "s"} passed`;
  return {
    verdict, summary, cases: candidate.size, baselineId: baseline?.id ?? null, evaluators,
    regressions: regressions.sort(byCase), improvements: improvements.sort(byCase),
  };
}
