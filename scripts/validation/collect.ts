/**
 * Validation harness, step 1: the noise model. Judges every answer of a stored gate run K times
 * with the judge cache off, and records each verdict. Read-only on the database: it calls the
 * judges directly (evaluateTrace) and writes nothing back; no gate run, no CI budget.
 *
 *   JUDGE_CACHE=off DATABASE_URL=... npx tsx scripts/validation/collect.ts \
 *     --experiment <id> --label v1 --passes 8 [--concurrency 8]
 *   ... --project <id> --trace-name NAME --evaluators a,b --limit 40 --label triage
 *     (production traces with distinct outputs, oldest first; the daily judge limit is bypassed)
 *
 * Writes data/validation/<label>.json: per case, per evaluator, one {passed, score} per pass.
 * Answers and reasoning are not stored, only verdicts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { db } from "../../src/lib/db";
import { evaluateTrace } from "../../src/lib/evaluators/run";
import { SkipEvaluation } from "../../src/lib/evaluators/types";
import { storedGate } from "../../src/lib/gate/experiments";

const arg = (name: string, def?: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (e) {
      // 402 (billing: credits depleted) and other client errors won't fix themselves.
      const status = (e as { status?: number }).status;
      if (e instanceof SkipEvaluation || attempt === 5 || (status !== undefined && status >= 400 && status < 500 && status !== 429)) throw e;
      await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
    }
  }
}

async function main() {
  if ((process.env.JUDGE_CACHE ?? "").toLowerCase() !== "off") throw new Error("set JUDGE_CACHE=off: the noise model needs fresh judgments");
  const experimentId = arg("--experiment"), projectId = arg("--project"), label = arg("--label");
  const passes = Number(arg("--passes", "8")), concurrency = Number(arg("--concurrency", "8"));
  if (!(experimentId || projectId) || !label || !/^[a-z0-9-]+$/.test(label)) throw new Error("usage: collect.ts (--experiment ID | --project ID --trace-name N --evaluators a,b) --label NAME [--passes 8]");
  const limit = arg("--limit") ? Number(arg("--limit")) : undefined;

  let gate: { evaluators: { id: string; callsModel: boolean }[] };
  let evaluators, traces: { id: string; caseKey: string | null; status: string }[];
  if (experimentId) {
    const e = await db.experiment.findUniqueOrThrow({ where: { id: experimentId } });
    gate = storedGate(e);
    evaluators = await db.evaluator.findMany({ where: { id: { in: gate.evaluators.map((g) => g.id) } } });
    traces = await db.trace.findMany({ where: { experimentId, repeatIndex: 0 }, select: { id: true, caseKey: true, status: true }, orderBy: { caseKey: "asc" }, take: limit });
  } else {
    const names = arg("--evaluators")!.split(",");
    evaluators = await db.evaluator.findMany({ where: { projectId, name: { in: names } } });
    if (evaluators.length !== names.length) throw new Error("unknown evaluator");
    gate = { evaluators: evaluators.map((ev) => ({ id: ev.id, callsModel: ev.type === "llm_judge" })) };
    const all = await db.trace.findMany({ where: { projectId, name: arg("--trace-name"), experimentId: null, status: "ok" }, select: { id: true, output: true, status: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const seen = new Set<string>();
    traces = all.filter((t) => !seen.has(t.output) && seen.add(t.output)).slice(0, limit).map((t, i) => ({ id: t.id, caseKey: `t${String(i).padStart(3, "0")}`, status: t.status }));
  }

  type Verdict = { passed: boolean; score: number } | { skipped: string };
  const cases: Record<string, Record<string, Verdict[]>> = {};
  const jobs: { key: string; traceId: string; ev: (typeof evaluators)[number]; n: number }[] = [];
  for (const t of traces) {
    cases[t.caseKey!] = {};
    for (const ev of evaluators) {
      const judge = gate.evaluators.find((g) => g.id === ev.id)!.callsModel;
      cases[t.caseKey!][ev.name] = [];
      // Assertions are deterministic: one evaluation stands for every pass.
      for (let n = 0; n < (judge ? passes : 1); n++) jobs.push({ key: t.caseKey!, traceId: t.id, ev, n });
    }
  }
  console.log(`${traces.length} answers, ${evaluators.length} evaluators, ${jobs.length} evaluations (${jobs.filter((j) => gate.evaluators.find((g) => g.id === j.ev.id)!.callsModel).length} judge calls)`);

  // Progress is saved as it goes, so a run that stops (credits, network) resumes where it was
  // and judge calls already paid for are never lost.
  mkdirSync("data/validation", { recursive: true });
  const partialPath = `data/validation/${label}.partial.json`;
  let cost = 0, calls = 0, done = 0, i = 0;
  if (existsSync(partialPath)) {
    const prev = JSON.parse(readFileSync(partialPath, "utf8"));
    for (const [k, byEval] of Object.entries(prev.cases as typeof cases)) for (const [ev, vs] of Object.entries(byEval)) if (cases[k]?.[ev]) vs.forEach((v, n) => { if (v) cases[k][ev][n] = v; });
    cost = prev.cost; calls = prev.calls;
    const before = jobs.length;
    jobs.splice(0, jobs.length, ...jobs.filter((j) => !cases[j.key][j.ev.name][j.n]));
    console.log(`resuming: ${before - jobs.length} evaluations already collected (${calls} judge calls, ${cost.toFixed(4)})`);
  }
  const save = () => {
    writeFileSync(`${partialPath}.tmp`, JSON.stringify({ cost, calls, cases }));
    renameSync(`${partialPath}.tmp`, partialPath);
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    try {
    while (i < jobs.length) {
      const j = jobs[i++];
      let v: Verdict;
      try {
        const r = await withRetry(() => evaluateTrace(j.ev, j.traceId, { judgeLimit: false }));
        if (r.cached) throw new Error("got a cached verdict with JUDGE_CACHE=off");
        if (r.usage) { cost += r.usage.costUsd; calls++; }
        v = { passed: r.passed, score: r.score };
      } catch (err) {
        if (!(err instanceof SkipEvaluation)) throw err;
        v = { skipped: err.message };
      }
      cases[j.key][j.ev.name][j.n] = v;
      if (++done % 20 === 0) save();
      if (done % 100 === 0) console.log(`  ${done}/${jobs.length}`);
    }
    } catch (e) {
      i = jobs.length; // stop the other workers
      save();
      throw e;
    }
  }));

  const out = {
    label, experimentId: experimentId ?? null, projectId: projectId ?? null, passes, judgeModel: process.env.JUDGE_MODEL ?? null, collectedAt: new Date().toISOString(),
    evaluators: evaluators.map((ev) => ({ name: ev.name, type: ev.type, judge: gate.evaluators.find((g) => g.id === ev.id)!.callsModel })),
    judgeCalls: calls, judgeCostUsd: Math.round(cost * 1e6) / 1e6, seconds: Math.round((Date.now() - started) / 1000),
    cases,
  };
  writeFileSync(`data/validation/${label}.json`, JSON.stringify(out, null, 1) + "\n");
  if (existsSync(partialPath)) renameSync(partialPath, `${partialPath}.done`);
  console.log(`wrote data/validation/${label}.json · ${calls} judge calls · $${cost.toFixed(4)} · ${out.seconds} s`);
  await db.$disconnect();
}

main().catch(async (e) => { console.error(e); await db.$disconnect(); process.exitCode = 1; });
