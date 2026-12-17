/** Per-case outcomes of a gate run, and their aggregation across repeats. */

export type RunStatus = "queued" | "running" | "done" | "failed" | "skipped";

/** One evaluation of one answer. */
export type CaseOutcome = {
  traceId: string;
  /** The app itself failed on this answer (non-zero exit, timeout, status "error"). */
  appError: boolean;
  status: RunStatus;
  passed: boolean | null;
  score: number | null;
};

/** case key -> evaluator name -> one outcome per repeat (repeat order). */
export type RunResults = Map<string, Map<string, CaseOutcome[]>>;

/** A case's result for one evaluator, across its repeats. */
export type Aggregate = {
  verdict: "pass" | "fail" | "skipped" | "errored";
  /** Share of judged repeats that passed (app errors count as fails); null if none judged. */
  passShare: number | null;
  meanScore: number | null;
  judged: number;
  appError: boolean;
  /** 0/1 per judged repeat, for the repeat-agreement statistics. */
  votes: number[];
  traceId: string;
};

/**
 * Majority across repeats. An app error is a fail whatever the evaluator said. Any
 * evaluation that failed to run makes the case "errored" (the result can't be trusted).
 * Repeats are odd, so a tie only happens when some repeats were skipped; it counts as fail.
 */
export function aggregate(outcomes: CaseOutcome[] | undefined): Aggregate {
  const os = outcomes ?? [];
  const votes: number[] = [];
  const scores: number[] = [];
  let errored = false;
  for (const o of os) {
    if (o.appError) { votes.push(0); scores.push(0); continue; }
    if (o.status === "done") { votes.push(o.passed ? 1 : 0); if (o.score !== null) scores.push(o.score); continue; }
    if (o.status !== "skipped") errored = true;
  }
  const judged = votes.length;
  const passShare = judged ? votes.reduce((a, b) => a + b, 0) / judged : null;
  const verdict = os.length === 0 || errored ? "errored" : judged === 0 ? "skipped" : passShare! > 0.5 ? "pass" : "fail";
  return {
    verdict, passShare, judged, votes, appError: os.some((o) => o.appError),
    meanScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    traceId: os[0]?.traceId ?? "",
  };
}

/** Pass-rate summary of one evaluator over a run's cases. */
export function passRate(results: RunResults, name: string) {
  let passed = 0, judged = 0, skipped = 0, errored = 0, appErrors = 0;
  for (const byEval of results.values()) {
    const a = aggregate(byEval.get(name));
    if (a.appError) appErrors++;
    if (a.verdict === "pass") { passed++; judged++; }
    else if (a.verdict === "fail") judged++;
    else if (a.verdict === "skipped") skipped++;
    else errored++;
  }
  return { passed, judged, skipped, errored, appErrors, passRate: judged ? passed / judged : null };
}

export type CaseChange = {
  key: string; evaluator: string;
  from: { passed: boolean; score: number | null; traceId: string };
  to: { passed: boolean; score: number | null; traceId: string };
};

/** Cases whose majority verdict flipped between baseline and candidate, for one evaluator. */
export function caseChanges(candidate: RunResults, baseline: RunResults, name: string) {
  const regressions: CaseChange[] = [], improvements: CaseChange[] = [];
  for (const [key, byEval] of candidate) {
    const now = aggregate(byEval.get(name));
    const then = aggregate(baseline.get(key)?.get(name));
    const decided = (a: Aggregate) => a.verdict === "pass" || a.verdict === "fail";
    if (!decided(now) || !decided(then) || now.verdict === then.verdict) continue;
    const change: CaseChange = {
      key, evaluator: name,
      from: { passed: then.verdict === "pass", score: then.meanScore, traceId: then.traceId },
      to: { passed: now.verdict === "pass", score: now.meanScore, traceId: now.traceId },
    };
    (now.verdict === "fail" ? regressions : improvements).push(change);
  }
  return { regressions, improvements };
}

export const byCase = (a: CaseChange, b: CaseChange) => a.key.localeCompare(b.key) || a.evaluator.localeCompare(b.evaluator);
export const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
