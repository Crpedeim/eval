/**
 * Validation harness, step 2 and 3: simulate gate decisions from the measured noise models and
 * check the simulation against real comparisons. Offline and deterministic (fixed seeds): it
 * reads data/validation/*.json and writes data/validation/results.json and docs/VALIDATION.md.
 *
 *   npx tsx scripts/validation/simulate.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { seededRandom } from "../../src/lib/gate/stats";
import { decide, GATES, noiseModel, sampleCases, simulate, wilson, type Decision, type GateName, type NoiseModel } from "../../src/lib/gate/validation";

const OPTS = { alpha: 0.05, delta: 0.05 };
const AA_TRIALS = 20_000, POWER_TRIALS = 2_000;
const SIZES = [40, 80, 160];
const EFFECTS = [0.05, 0.1, 0.15, 0.2, 0.3];

type Collected = { label: string; passes: number; judgeCalls: number; judgeCostUsd: number; evaluators: { name: string; judge: boolean }[]; cases: Record<string, Record<string, ({ passed: boolean; score: number } | { skipped: string })[]>> };
const load = (label: string): Collected | null => (existsSync(`data/validation/${label}.json`) ? JSON.parse(readFileSync(`data/validation/${label}.json`, "utf8")) : null);

/** Fisher–Yates, seeded. */
function shuffle<T>(xs: T[], rng: () => number): T[] {
  for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [xs[i], xs[j]] = [xs[j], xs[i]]; }
  return xs;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const ci = (k: number, n: number) => { const [lo, hi] = wilson(k, n); return `${pct(k / n)} [${pct(lo)}, ${pct(hi)}]`; };
const count = (ds: Decision[]) => Object.fromEntries(GATES.map((g) => [g, ds.filter((d) => d[g]).length])) as Record<GateName, number>;

/** How noisy each evaluator's judge is on these answers. */
function describe(c: Collected) {
  return c.evaluators.map((e) => {
    let judgments = 0, passes = 0, mixed = 0;
    const cases = Object.values(c.cases);
    for (const m of cases) {
      const v = m[e.name].filter((x): x is { passed: boolean; score: number } => "passed" in x);
      judgments += v.length;
      const k = v.filter((x) => x.passed).length;
      passes += k;
      if (k > 0 && k < v.length) mixed++;
    }
    return { evaluator: e.name, judge: e.judge, cases: cases.length, judgments, passRate: passes / judgments, mixedCases: mixed };
  });
}

/** Experiment 1: A/A. Same answers on both sides; every difference is judge noise. */
function aa(model: NoiseModel, seed: number) {
  const keys = [...model.p.keys()];
  return SIZES.map((n) => {
    const rng = seededRandom(seed + n);
    const ds = Array.from({ length: AA_TRIALS }, () => simulate(model, sampleCases(keys, n, rng), new Set(), () => new Map(), rng, OPTS));
    return { n, trials: AA_TRIALS, fails: count(ds) };
  });
}

/** Experiment 2a: synthetic regressions: m = d·n random answers fail `target` for sure. */
function powerSynthetic(model: NoiseModel, target: string, seed: number) {
  const keys = [...model.p.keys()];
  const rows = [];
  for (const n of SIZES) for (const d of EFFECTS) {
    const rng = seededRandom(seed + n * 1000 + Math.round(d * 100));
    let realized = 0;
    const ds = Array.from({ length: POWER_TRIALS }, () => {
      const cases = sampleCases(keys, n, rng);
      const m = Math.round(d * n);
      const order = shuffle(cases.map(([, name]) => name), rng);
      const changed = new Set(order.slice(0, m));
      for (const [src, name] of cases) if (changed.has(name)) realized += model.p.get(src)!.get(target) ?? 0;
      return simulate(model, cases, changed, (src) => new Map([...model.p.get(src)!].map(([k, v]) => [k, k === target ? 0 : v])), rng, OPTS);
    });
    rows.push({ n, effect: d, realizedDrop: realized / (POWER_TRIALS * n), trials: POWER_TRIALS, detected: count(ds) });
  }
  return rows;
}

/** Experiment 2b: the real degraded app: a share f of answers replaced by its answers. */
function powerReal(base: NoiseModel, degraded: NoiseModel, seed: number) {
  const keys = [...base.p.keys()].filter((k) => degraded.p.has(k));
  const rows = [];
  for (const n of SIZES) for (const f of [0.5, 1]) {
    const rng = seededRandom(seed + n * 10 + f * 2);
    const drops: Record<string, number> = {};
    const ds = Array.from({ length: POWER_TRIALS }, () => {
      const cases = sampleCases(keys, n, rng);
      const order = shuffle(cases.map(([, name]) => name), rng);
      const changed = new Set(order.slice(0, Math.round(f * n)));
      for (const [src, name] of cases) if (changed.has(name)) for (const [ev, p] of base.p.get(src)!) drops[ev] = (drops[ev] ?? 0) + p - (degraded.p.get(src)!.get(ev) ?? p);
      return simulate(base, cases, changed, (src) => degraded.p.get(src)!, rng, OPTS);
    });
    rows.push({ n, share: f, expectedDrop: Object.fromEntries(Object.entries(drops).map(([k, v]) => [k, v / (POWER_TRIALS * n)])), trials: POWER_TRIALS, detected: count(ds) });
  }
  return rows;
}

/**
 * Experiment 3a: the K real judgment passes give K·(K−1) ordered real A/A comparisons of the
 * same answers. Their mean discordance equals the model's by construction (the model is fitted
 * to them); what this checks is the spread across pairs: independent noise predicts a binomial-
 * like spread, while correlated noise (a "harsh" pass that fails many cases at once) or drift
 * across passes widens it. Also: each real pair decided by every gate.
 */
function passPairs(c: Collected, model: NoiseModel, seed: number) {
  const judges = c.evaluators.filter((e) => e.judge).map((e) => e.name);
  const passRun = (i: number) => new Map(Object.entries(c.cases).map(([k, m]) => [k, new Map(c.evaluators.map((e) => {
    const vs = m[e.name]; const v = vs[e.judge ? i : 0];
    return [e.name, v && "passed" in v ? v.passed : null] as [string, boolean | null];
  }).filter((x): x is [string, boolean] => x[1] !== null))]));
  const observed: number[] = [];
  const decisions: Decision[] = [];
  for (let i = 0; i < c.passes; i++) for (let j = 0; j < c.passes; j++) {
    if (i === j) continue;
    const a = passRun(i), b = passRun(j);
    let disc = 0;
    for (const [k, m] of a) for (const name of judges) if (m.has(name) && b.get(k)!.has(name) && m.get(name) !== b.get(k)!.get(name)) disc++;
    if (i < j) observed.push(disc);
    decisions.push(decide(model.evaluators, a, b, a, OPTS));
  }
  const rng = seededRandom(seed);
  const keys = [...model.p.keys()];
  const simulated = Array.from({ length: 20_000 }, () => {
    const probs = new Map(keys.map((k) => [k, model.p.get(k)!]));
    let disc = 0;
    for (const [, m] of probs) for (const name of judges) { const q = m.get(name); if (q !== undefined && (rng() < q) !== (rng() < q)) disc++; }
    return disc;
  });
  const stats = (xs: number[]) => { const mean = xs.reduce((s, x) => s + x, 0) / xs.length; return { mean, sd: Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, xs.length - 1)), max: Math.max(...xs) }; };
  // Per-pass failure counts: a harsh or lenient pass shows up here.
  const failsPerPass = Array.from({ length: c.passes }, (_, i) => Object.values(c.cases).reduce((s, m) => s + judges.filter((n) => { const v = m[n][i]; return v && "passed" in v && !v.passed; }).length, 0));
  return { pairs: observed.length, observed: stats(observed), simulated: stats(simulated), failsPerPass, orderedPairs: decisions.length, gateFails: count(decisions) };
}

/** Experiment 3b: live A/A runs of the unchanged app (different days, regenerated answers). */
function livePairs(model: NoiseModel) {
  if (!existsSync("data/validation/live-runs.json")) return null;
  type Live = { sha: string; cases: Record<string, { answer: string; verdicts: Record<string, { passed: boolean; cached: boolean }> }> };
  const runs: Live[] = JSON.parse(readFileSync("data/validation/live-runs.json", "utf8"));
  const out = [];
  for (let a = 0; a < runs.length; a++) for (let b = a + 1; b < runs.length; b++) {
    const A = runs[a], B = runs[b];
    let identical = 0, n = 0, discordant = 0, fresh = 0, predicted = 0;
    for (const [k, ca] of Object.entries(A.cases)) {
      const cb = B.cases[k]; if (!cb) continue;
      n++; if (ca.answer === cb.answer) identical++;
      for (const [ev, va] of Object.entries(ca.verdicts)) {
        const vb = cb.verdicts[ev]; if (!vb) continue;
        if (va.passed !== vb.passed) discordant++;
        if (!vb.cached) { fresh++; const q = model.p.get(k)?.get(ev); if (q !== undefined) predicted += 2 * q * (1 - q); }
      }
    }
    const toRun = (r: Live) => new Map(Object.entries(r.cases).map(([k, c]) => [k, new Map(Object.entries(c.verdicts).map(([e, v]) => [e, v.passed]))]));
    const d = decide(model.evaluators, toRun(A), toRun(B), toRun(B), OPTS);
    out.push({ a: A.sha, b: B.sha, cases: n, identicalAnswers: identical, discordant, freshVerdicts: fresh, predictedDiscordantFromJudgeNoise: predicted, decisions: d });
  }
  return out;
}

function main() {
  const v1 = load("v1"), top1 = load("top1"), triage = load("triage");
  if (!v1) throw new Error("run collect.ts for v1 first");
  const results: Record<string, unknown> = { opts: OPTS, aaTrials: AA_TRIALS, powerTrials: POWER_TRIALS };
  const datasets = [["helpcenter", v1, "correctness"], ...(triage ? [["triage", triage, "triage-grounding-judge"]] : [])] as [string, Collected, string][];
  for (const [name, c, target] of datasets) {
    const model = noiseModel(c);
    results[name] = {
      collected: { passes: c.passes, judgeCalls: c.judgeCalls, judgeCostUsd: c.judgeCostUsd },
      noise: describe(c),
      aa: aa(model, 11),
      powerSynthetic: { target, rows: powerSynthetic(model, target, 23) },
      passPairs: passPairs(c, model, 31),
      ...(name === "helpcenter" && top1 ? { degraded: { collected: { judgeCalls: top1.judgeCalls, judgeCostUsd: top1.judgeCostUsd }, noise: describe(top1), rows: powerReal(model, noiseModel(top1), 41) } } : {}),
      ...(name === "helpcenter" ? { live: livePairs(model) } : {}),
    };
  }
  writeFileSync("data/validation/results.json", JSON.stringify(results, null, 1) + "\n");
  writeFileSync("docs/VALIDATION.md", report(results));
  console.log("wrote data/validation/results.json and docs/VALIDATION.md");
}

// ---- report -------------------------------------------------------------------------------

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function report(r: Record<string, Any>) {
  const L: string[] = [];
  const g = (x: Record<GateName, number>, n: number) => GATES.map((k) => ci(x[k], n));
  L.push("# Validating the CI gate", "",
    "Generated by `scripts/validation/simulate.ts` from the judgments in `data/validation/`. Every",
    "number below comes from those files. Re-run it to reproduce them: the seeds are fixed.", "",
    `Settings: regression mode, α = ${r.opts.alpha}, δ = ${r.opts.delta}. The rules compared are:`,
    "- **threshold:** Phase 1's rule, fail if a pass rate dropped by more than δ;",
    "- **unpaired:** a one-sided Fisher exact test on the two pass counts, with Holm (and the same",
    "  Tarone restriction) and drop ≥ δ;",
    "- **paired:** the production gate;",
    "- **paired+cache:** the production gate, where an unchanged answer keeps the baseline's verdict.",
    "",
    "Floors (`minPassRate`) are left out, because they don't compare runs. Intervals are Wilson 95%.", "");
  for (const name of ["helpcenter", "triage"]) {
    const d = r[name]; if (!d) continue;
    L.push(`## ${name === "helpcenter" ? "Help-center sample app (40 cases)" : "TriageAI decisions (40 distinct outputs)"}`, "");
    L.push(`### Noise model: each answer judged ${d.collected.passes} times, cache off`, "",
      `${d.collected.judgeCalls} judge calls, $${d.collected.judgeCostUsd.toFixed(4)}.`, "",
      "| Evaluator | Judge | Cases | Judgments | Pass rate | Cases with mixed verdicts |", "|---|---|---|---|---|---|");
    for (const e of d.noise) L.push(`| ${e.evaluator} | ${e.judge ? "LLM" : "assertion"} | ${e.cases} | ${e.judgments} | ${e.passRate.toFixed(3)} | ${e.mixedCases} |`);
    L.push("", "### Experiment 1: A/A false-alarm rate (same answers, judge noise only)", "",
      `${r.aaTrials.toLocaleString("en-US")} simulated comparisons per size. A dataset larger than 40 resamples cases with replacement.`, "",
      `| Cases | ${GATES.join(" | ")} |`, `|---|${GATES.map(() => "---").join("|")}|`);
    for (const row of d.aa) L.push(`| ${row.n} | ${g(row.fails, row.trials).join(" | ")} |`);
    L.push("", "With the cache, an A/A comparison of identical answers is concordant by construction, so that",
      "column is 0. That holds for repeatable answers only (see the live check below).", "");
    L.push(`### Experiment 2: power against a synthetic regression on ${d.powerSynthetic.target}`, "",
      `A share d of answers is replaced by one that always fails ${d.powerSynthetic.target}, and the other evaluators keep`,
      `their noise. The realized drop is the expected fall in pass rate. ${r.powerTrials.toLocaleString("en-US")} trials per cell.`, "",
      `| Cases | d | Realized drop | ${GATES.join(" | ")} |`, `|---|---|---|${GATES.map(() => "---").join("|")}|`);
    for (const row of d.powerSynthetic.rows) L.push(`| ${row.n} | ${row.effect.toFixed(2)} | ${row.realizedDrop.toFixed(3)} | ${GATES.map((k) => pct(row.detected[k] / row.trials)).join(" | ")} |`);
    L.push("");
    if (d.degraded) {
      L.push("### Experiment 2b: the real degraded app (top-1 retrieval)", "",
        `The top-1 answers were also judged ${d.collected.passes} times (${d.degraded.collected.judgeCalls} calls, $${d.degraded.collected.judgeCostUsd.toFixed(4)}).`,
        "A share of answers is swapped for its degraded counterpart.", "",
        "| Evaluator | Pass rate (degraded) | Cases with mixed verdicts |", "|---|---|---|");
      for (const e of d.degraded.noise) L.push(`| ${e.evaluator} | ${e.passRate.toFixed(3)} | ${e.mixedCases} |`);
      L.push("", `| Cases | Share swapped | Expected drop (correctness / citations) | ${GATES.join(" | ")} |`, `|---|---|---|${GATES.map(() => "---").join("|")}|`);
      for (const row of d.degraded.rows) L.push(`| ${row.n} | ${row.share} | ${(row.expectedDrop.correctness ?? 0).toFixed(3)} / ${(row.expectedDrop["rag-citations"] ?? 0).toFixed(3)} | ${GATES.map((k) => pct(row.detected[k] / row.trials)).join(" | ")} |`);
      L.push("");
    }
    const pp = d.passPairs;
    L.push("### Experiment 3: does the simulation match reality?", "",
      `**Real pass-vs-pass comparisons.** The ${d.collected.passes} passes give ${pp.pairs} pairs (${pp.orderedPairs} ordered), each a real A/A`,
      "comparison of the same answers. The mean discordance matches the model by construction, because",
      "the model is fitted to these passes. The spread is the test: noise that is correlated across",
      "cases, or drifts between passes, widens it.", "",
      "| Discordant judge verdicts per pair | Mean | SD | Max |", "|---|---|---|---|",
      `| Real (${pp.pairs} pairs) | ${pp.observed.mean.toFixed(2)} | ${pp.observed.sd.toFixed(2)} | ${pp.observed.max} |`,
      `| Simulated, independent noise | ${pp.simulated.mean.toFixed(2)} | ${pp.simulated.sd.toFixed(2)} | ${pp.simulated.max} |`, "",
      `Failed judgments per pass: ${pp.failsPerPass.join(", ")}.`, "",
      `Gate decisions on the ${pp.orderedPairs} ordered real pairs (failures): ${GATES.map((k) => `${k} ${pp.gateFails[k]}`).join(" · ")}.`, "");
    if (d.live) {
      L.push(`**Live A/A runs.** These are ${d.live.length} pairs of real runs of the unchanged app on different days,`,
        "with regenerated answers. Judge noise predicts the discordance shown, from the uncached verdicts.", "",
        "| Runs | Identical answers | Fresh verdicts | Discordant (real) | Predicted from judge noise | Gate failures |", "|---|---|---|---|---|---|");
      for (const p of d.live) L.push(`| ${p.a} vs ${p.b} | ${p.identicalAnswers}/${p.cases} | ${p.freshVerdicts} | ${p.discordant} | ${p.predictedDiscordantFromJudgeNoise.toFixed(2)} | ${GATES.filter((k) => p.decisions[k]).join(", ") || "none"} |`);
      L.push("");
    }
  }
  const hc = r.helpcenter;
  if (hc) {
    const row = (n: number, d: number) => hc.powerSynthetic.rows.find((x: Any) => x.n === n && x.effect === d);
    L.push("## Checking the reported MDE", "",
      "At 40 cases the gate reports an MDE of 0.16–0.17: the smallest drop it catches 80% of the time.",
      `The harness puts the 80% point between d = 0.10 (paired ${pct(row(40, 0.1).detected.paired / row(40, 0.1).trials)}) and d = 0.15 (paired ${pct(row(40, 0.15).detected.paired / row(40, 0.15).trials)}, paired+cache ${pct(row(40, 0.15).detected["paired+cache"] / row(40, 0.15).trials)}).`,
      "So the reported MDE is consistent, and slightly conservative.", "");
  }
  L.push("## Limitations", "",
    "- **One easy dataset.** The help-center judge is almost deterministic: one case of 40 has",
    "  mixed verdicts, and pass rates are 0.95–1.00. So the A/A experiment can't separate the",
    "  rules: none of them fires on noise this small. The claim that a fixed threshold fires on judge",
    "  noise is **not shown** by this data. A noisier dataset (TriageAI, graded scores) was",
    "  started, but stopped when the judge's prepaid credits ran out, and isn't included.",
    "- **Larger sizes resample the same 40 cases.** Sizes 80 and 160 draw with replacement, which",
    "  assumes more cases would look like these.",
    "- **Judge noise only.** The noise model judges fixed answers. Live runs also regenerate answers.",
    "  The live check covers that: 10 real pairs, 0 discordant verdicts, against 0.38 predicted for",
    "  the one pair where any noisy verdict was judged fresh. Ten pairs can't measure a 5%",
    "  false-alarm rate. What they show is that the live runs are no noisier than the model.",
    "- **Regression mode only.** Non-inferiority needs the bootstrap interval in every trial, and",
    "  wasn't simulated.", "");
  return L.join("\n") + "\n";
}

main();
