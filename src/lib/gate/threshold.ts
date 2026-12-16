/**
 * The Phase 1 gate: minimum pass rates, and a maximum drop against the baseline (the last
 * passing run on the default branch). Pure, so it is tested on fixtures. Phase 2 replaces the
 * drop rule with a paired statistical test; this one stays as the comparison for validation.
 */

export type RunStatus = "queued" | "running" | "done" | "failed" | "skipped";

export type CaseOutcome = {
  traceId: string;
  /** The app itself failed on this case (non-zero exit, timeout, status "error"). */
  appError: boolean;
  status: RunStatus;
  passed: boolean | null;
  score: number | null;
};

/** case key -> evaluator name -> outcome */
export type RunResults = Map<string, Map<string, CaseOutcome>>;

export type GateRule = { name: string; configHash: string; minPassRate?: number; maxDrop?: number };

export type Baseline = { id: string; hashes: Record<string, string>; results: RunResults };

export type EvaluatorVerdict = {
  name: string;
  status: "pass" | "fail" | "error" | "no_data";
  passRate: number | null;
  passed: number;
  /** Cases with a verdict (app errors included, as fails). */
  judged: number;
  skipped: number;
  /** Evaluations that failed to run (infrastructure), which make the result unreliable. */
  errored: number;
  appErrors: number;
  minPassRate: number | null;
  maxDrop: number | null;
  baselinePassRate: number | null;
  /** candidate − baseline pass rate, when the baseline is comparable. */
  delta: number | null;
  /** Why there is no comparison, when there isn't. */
  baselineNote: string | null;
  reasons: string[];
};

export type CaseChange = {
  key: string; evaluator: string;
  from: { passed: boolean; score: number | null; traceId: string };
  to: { passed: boolean; score: number | null; traceId: string };
};

export type GateStats = {
  verdict: "pass" | "fail" | "inconclusive";
  summary: string;
  cases: number;
  baselineId: string | null;
  evaluators: EvaluatorVerdict[];
  regressions: CaseChange[];
  improvements: CaseChange[];
};

/** The outcome as the gate counts it: an app error is a fail whatever the evaluator said. */
function verdictOf(o: CaseOutcome | undefined): "pass" | "fail" | "skipped" | "errored" {
  if (!o) return "errored";
  if (o.appError) return "fail";
  if (o.status === "done") return o.passed ? "pass" : "fail";
  if (o.status === "skipped") return "skipped";
  return "errored";
}

function rate(results: RunResults, name: string) {
  let passed = 0, judged = 0, skipped = 0, errored = 0, appErrors = 0;
  for (const byEval of results.values()) {
    const o = byEval.get(name);
    if (o?.appError) appErrors++;
    const v = verdictOf(o);
    if (v === "pass") { passed++; judged++; }
    else if (v === "fail") judged++;
    else if (v === "skipped") skipped++;
    else errored++;
  }
  return { passed, judged, skipped, errored, appErrors, passRate: judged ? passed / judged : null };
}

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const EPS = 1e-9;

export function scoreGate(rules: GateRule[], candidate: RunResults, baseline: Baseline | null): GateStats {
  const evaluators: EvaluatorVerdict[] = [];
  const regressions: CaseChange[] = [];
  const improvements: CaseChange[] = [];

  for (const rule of rules) {
    const c = rate(candidate, rule.name);
    const reasons: string[] = [];
    const comparable = baseline !== null && baseline.hashes[rule.name] === rule.configHash;
    const baselineNote = baseline === null
      ? "no baseline yet (no passing run of this dataset version on the default branch)"
      : !(rule.name in baseline.hashes)
        ? "the baseline did not run this evaluator"
        : !comparable ? "the evaluator's config changed since the baseline, so its scores are not comparable" : null;
    const b = comparable ? rate(baseline!.results, rule.name) : null;
    const delta = b?.passRate != null && c.passRate != null ? c.passRate - b.passRate : null;

    let status: EvaluatorVerdict["status"];
    if (c.errored > 0) {
      status = "error";
      reasons.push(`${c.errored} evaluation${c.errored === 1 ? "" : "s"} failed to run`);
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

    if (comparable) {
      for (const [key, byEval] of candidate) {
        const now = byEval.get(rule.name);
        const then = baseline!.results.get(key)?.get(rule.name);
        const vn = verdictOf(now), vt = verdictOf(then);
        if ((vn !== "pass" && vn !== "fail") || (vt !== "pass" && vt !== "fail") || vn === vt) continue;
        const change: CaseChange = {
          key, evaluator: rule.name,
          from: { passed: vt === "pass", score: then!.score, traceId: then!.traceId },
          to: { passed: vn === "pass", score: now!.score, traceId: now!.traceId },
        };
        (vn === "fail" ? regressions : improvements).push(change);
      }
    }

    evaluators.push({
      name: rule.name, status, passRate: c.passRate, passed: c.passed, judged: c.judged,
      skipped: c.skipped, errored: c.errored, appErrors: c.appErrors,
      minPassRate: rule.minPassRate ?? null, maxDrop: rule.maxDrop ?? null,
      baselinePassRate: b?.passRate ?? null, delta, baselineNote, reasons,
    });
  }

  const failed = evaluators.filter((e) => e.status === "fail");
  const unsure = evaluators.filter((e) => e.status === "error" || e.status === "no_data");
  // A measured failure is reported even if another evaluator couldn't decide.
  const verdict = failed.length ? "fail" : unsure.length ? "inconclusive" : "pass";
  const summary = verdict === "fail"
    ? `${failed.map((e) => e.name).join(", ")} failed: ${failed.flatMap((e) => e.reasons).join("; ")}`
    : verdict === "inconclusive"
      ? `could not decide: ${unsure.map((e) => `${e.name} (${e.reasons.join("; ")})`).join(", ")}`
      : `all ${evaluators.length} evaluator${evaluators.length === 1 ? "" : "s"} passed`;
  const byKey = (a: CaseChange, b: CaseChange) => a.key.localeCompare(b.key) || a.evaluator.localeCompare(b.evaluator);
  return {
    verdict, summary, cases: candidate.size, baselineId: baseline?.id ?? null, evaluators,
    regressions: regressions.sort(byKey), improvements: improvements.sort(byKey),
  };
}
