/**
 * Integration tests for the CI gate engine against a real Postgres: dataset versions,
 * experiment creation (idempotency, CI budget), tagged traces through the real API route,
 * seal, the exactly-once completion claim, scoring against a baseline, and the sweeper.
 * Only runs with TEST_DATABASE_URL / TEST_DIRECT_URL; deletes what it creates. No model is
 * called: evaluations are settled directly in the database.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

const HAS_DB = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_DIRECT_URL);
if (HAS_DB) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.DIRECT_URL = process.env.TEST_DIRECT_URL;
}

describe("CI gate engine", { skip: !HAS_DB && "set TEST_DATABASE_URL and TEST_DIRECT_URL to a test database" }, () => {
  let db: typeof import("../db").db;
  let gate: typeof import("./experiments");
  let datasets: typeof import("./datasets");
  let score: typeof import("./score");
  let traces: typeof import("../../app/api/v1/traces/route");
  let NextRequest: typeof import("next/server").NextRequest;
  let orgId: string, projectId: string, otherProjectId: string, key: string, otherKey: string;
  const CASES = ["a", "b", "c", "d", "e"].map((k) => ({ key: k, input: `question ${k}`, expected: `answer ${k}` }));
  // maxDrop is the Phase 1 name for an evaluator's delta, still accepted.
  const RULES = { mode: "regression" as const, alpha: 0.05, delta: 0.05, evaluators: [{ name: "judge", minPassRate: 0.6, maxDrop: 0.1 }, { name: "nonempty", minPassRate: 1 }] };

  const post = (k: string, body: unknown) => traces.POST(new NextRequest("http://test/api/v1/traces", {
    method: "POST", headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const caseTrace = (experimentId: string, caseKey: string, extra: Record<string, unknown> = {}) =>
    ({ name: "app.answer", input: `question ${caseKey}`, output: `answer ${caseKey}`, model: "m", experiment: { id: experimentId, caseKey }, ...extra });

  /** Settle every queued run of an experiment: the judge passes the cases in `pass` (or where `pass` says so). */
  async function settle(experimentId: string, pass: string[] | ((caseKey: string, repeat: number) => boolean)) {
    const runs = await db.evalRun.findMany({
      where: { trace: { experimentId } }, select: { id: true, trace: { select: { caseKey: true, repeatIndex: true } }, evaluator: { select: { name: true } } },
    });
    const judge = typeof pass === "function" ? pass : (k: string) => pass.includes(k);
    for (const r of runs) {
      const passed = r.evaluator.name === "nonempty" || judge(r.trace.caseKey!, r.trace.repeatIndex ?? 0);
      await db.evalRun.update({ where: { id: r.id }, data: { status: "done", passed, score: passed ? 1 : 0 } });
    }
  }

  before(async () => {
    ({ db } = await import("../db"));
    gate = await import("./experiments");
    datasets = await import("./datasets");
    score = await import("./score");
    traces = await import("../../app/api/v1/traces/route");
    ({ NextRequest } = await import("next/server"));
    const { generateApiKey } = await import("../api-key");
    const org = await db.organization.create({ data: { slug: `gate-test-${Date.now()}`, name: "gate test" } });
    orgId = org.id;
    const [p, o] = await Promise.all([
      db.project.create({ data: { orgId, name: "gate" } }),
      db.project.create({ data: { orgId, name: "other" } }),
    ]);
    projectId = p.id; otherProjectId = o.id;
    await db.evaluator.createMany({ data: [
      { projectId, name: "judge", type: "llm_judge", config: { rubric: "Is it right?" } },
      { projectId, name: "nonempty", type: "assertion", config: { rule: "non_empty" } },
      { projectId, name: "production-only", type: "assertion", config: { rule: "non_empty" } },
    ] });
    for (const [pid, set] of [[projectId, (v: string) => (key = v)], [otherProjectId, (v: string) => (otherKey = v)]] as const) {
      const k = generateApiKey();
      await db.apiKey.create({ data: { projectId: pid, hashedKey: k.hashedKey, prefix: k.prefix, name: "test" } });
      set(k.raw);
    }
  });

  after(async () => {
    if (!HAS_DB) return;
    const ids = (await db.experiment.findMany({ where: { projectId }, select: { id: true } })).map((e) => e.id);
    await db.$executeRaw`delete from pgboss.job where data->>'experimentId' = any(${ids}::text[]) or data->>'projectId' = ${projectId}`;
    await db.organization.delete({ where: { id: orgId } });
    const { getBoss } = await import("../queue");
    await (await getBoss()).stop({ graceful: false, timeout: 2000 });
    await db.$disconnect();
  });

  let versionId: string;

  test("dataset versions are content-addressed: same cases (any order) = one version", async () => {
    const [x, y] = await Promise.all([
      datasets.createDatasetVersion(projectId, "qa", CASES),
      datasets.createDatasetVersion(projectId, "qa", [...CASES].reverse()),
    ]);
    assert.equal(x.version.id, y.version.id);
    assert.equal([x.created, y.created].filter(Boolean).length, 1);
    const changed = await datasets.createDatasetVersion(projectId, "qa", [...CASES.slice(0, 4), { ...CASES[4], expected: "other" }]);
    assert.notEqual(changed.version.id, x.version.id);
    versionId = x.version.id;
  });

  test("experiments: unknown evaluator 422, identical request reused, CI budget all-or-nothing", async () => {
    await assert.rejects(
      gate.createExperiment(projectId, { datasetVersionId: versionId, gate: { ...RULES, evaluators: [{ name: "nope", minPassRate: 1 }] }, onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 1 }),
      (e: InstanceType<typeof gate.GateError>) => e.status === 422 && /unknown evaluator: nope/.test(e.message) && (e.details!.available as string[]).includes("judge"),
    );
    const input = { datasetVersionId: versionId, gate: RULES, gitSha: "sha-budget", onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 1 };
    // 5 cases x 1 judge = 5 calls each; with 7 left only one of three concurrent creates fits.
    process.env.CI_JUDGE_DAILY_LIMIT = "7";
    try {
      const results = await Promise.allSettled([0, 1, 2].map((i) => gate.createExperiment(projectId, { ...input, gitSha: `sha-budget-${i}` })));
      const ok = results.filter((r) => r.status === "fulfilled");
      const refused = results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason);
      assert.equal(ok.length, 1);
      assert.ok(refused.every((e) => e.status === 429 && e.details.needed === 5 && e.details.remaining === 2));
      const [u] = await db.$queryRaw<{ ciCalls: number }[]>`select "ciCalls" from "JudgeUsage" where "projectId" = ${projectId}`;
      assert.equal(u.ciCalls, 5);
      const again = await gate.createExperiment(projectId, { ...input, gitSha: "sha-budget-" + (results.findIndex((r) => r.status === "fulfilled")) });
      assert.equal(again.reused, true, "a CI re-run returns the same experiment and reserves nothing");
      const [u2] = await db.$queryRaw<{ ciCalls: number }[]>`select "ciCalls" from "JudgeUsage" where "projectId" = ${projectId}`;
      assert.equal(u2.ciCalls, 5);
    } finally {
      delete process.env.CI_JUDGE_DAILY_LIMIT;
      await db.experiment.deleteMany({ where: { projectId, gitSha: { startsWith: "sha-budget" } } });
    }
  });

  let baseId: string;

  test("tagged traces: gate evaluators only, reference attached, duplicates and foreign keys refused", async () => {
    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "base", onDefaultBranch: true, timeoutSeconds: 600, force: false, repeats: 1 });
    baseId = experiment.id;
    const first = await post(key, caseTrace(baseId, "a"));
    assert.equal(first.status, 202);
    const body = await first.json();
    assert.equal(body.evalsQueued, 2, "judge + nonempty, not production-only");
    const t = await db.trace.findUniqueOrThrow({ where: { id: body.id }, include: { evalRuns: { include: { evaluator: true } } } });
    assert.deepEqual(t.evalRuns.map((r) => r.evaluator.name).sort(), ["judge", "nonempty"]);
    assert.ok(t.evalRuns.every((r) => r.configHash && r.configHash.length === 64));
    assert.equal((t.metadata as { reference: string }).reference, "answer a");

    const dup = await post(key, caseTrace(baseId, "a"));
    assert.equal(dup.status, 200);
    assert.equal((await dup.json()).id, body.id);
    assert.equal((await post(otherKey, caseTrace(baseId, "b"))).status, 404, "another project's key can't post into it");
    assert.equal((await post(key, caseTrace(baseId, "zzz"))).status, 422);

    await assert.rejects(gate.sealExperiment(projectId, baseId), (e: { status: number; details: { missing: string[] } }) =>
      e.status === 409 && e.details.missing.join() === "b,c,d,e");
    for (const k of ["b", "c", "d", "e"]) assert.equal((await post(key, caseTrace(baseId, k))).status, 202);
  });

  test("completion: 20 concurrent checks after the last settle claim scoring exactly once", async () => {
    const sealed = await gate.sealExperiment(projectId, baseId);
    assert.equal(sealed.status, "sealed");
    assert.equal(sealed.expectedRuns, 10);
    assert.equal(await gate.tryCompleteExperiment(baseId), false, "nothing settled yet");
    await settle(baseId, ["a", "b", "c", "d", "e"]);
    const claims = await Promise.all(Array.from({ length: 20 }, () => gate.tryCompleteExperiment(baseId)));
    assert.equal(claims.filter(Boolean).length, 1);
    const [{ n }] = await db.$queryRaw<{ n: number }[]>`select count(*)::int as n from pgboss.job where name = 'experiment-score' and data->>'experimentId' = ${baseId}`;
    assert.equal(n, 1);
    await score.scoreExperiment(baseId);
    const done = await db.experiment.findUniqueOrThrow({ where: { id: baseId } });
    assert.equal(done.status, "complete");
    assert.equal(done.verdict, "pass");
    assert.equal(done.baselineExperimentId, null);
  });

  test("scoring against the baseline: paired comparison per evaluator, floors still apply, regressed cases named", async () => {
    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "pr", onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 1 });
    for (const k of ["a", "b", "c", "d"]) await post(key, caseTrace(experiment.id, k));
    await post(key, caseTrace(experiment.id, "e", { status: "error", output: "" }));
    await gate.sealExperiment(projectId, experiment.id);
    await settle(experiment.id, ["a", "b", "c", "e"]); // d regresses; e passes the judge but the app errored
    assert.equal(await gate.tryCompleteExperiment(experiment.id), true);
    await score.scoreExperiment(experiment.id);
    const v = await gate.experimentView(projectId, experiment.id);
    assert.equal(v.status, "complete");
    assert.equal(v.verdict, "fail");
    assert.equal(v.baselineExperimentId, baseId);
    const stats = v.stats as unknown as import("./paired").GateStats;
    assert.equal(stats.version, 2);
    const judge = stats.evaluators.find((e) => e.name === "judge")!;
    assert.equal(judge.passRate, 0.6);
    assert.equal(judge.appErrors, 1);
    assert.equal(judge.delta, 0.1, "maxDrop was stored as this evaluator's delta");
    assert.equal(judge.paired!.regressions, 2);
    assert.ok(Math.abs(judge.paired!.p - 0.25) < 1e-12, "2 regressions, 0 improvements: p = 1/4");
    assert.equal(judge.status, "pass", "two flips in five cases are not evidence of a regression");
    assert.equal(stats.thresholdVerdict, "fail", "the fixed 10-point drop rule would have failed it");
    assert.deepEqual(stats.regressions.filter((r) => r.evaluator === "judge").map((r) => r.key), ["d", "e"]);
    assert.equal(stats.evaluators.find((e) => e.name === "nonempty")!.status, "fail", "the errored case fails every evaluator's floor");
  });

  test("judge cache: an identical answer reuses the verdict; a changed answer, rubric or repeat, or a production trace, calls the judge", async () => {
    const { evaluateTrace } = await import("../evaluators/run");
    const { setJudgeProviderForTests } = await import("../providers");
    let calls = 0;
    setJudgeProviderForTests({
      name: "fake", model: "fake-judge",
      complete: async (req) => { calls++; return { model: req.model ?? "fake-judge", data: { reasoning: `call ${calls}`, score: 0.9 }, usage: { promptTokens: 10, completionTokens: 5, thoughtsTokens: 0 }, latencyMs: 1 }; },
    });
    const created: string[] = [];
    let prodTraceId: string | undefined;
    try {
      const judge = await db.evaluator.findFirstOrThrow({ where: { projectId, name: "judge" } });
      const answer = async (sha: string, k: string, output: string, repeats = 1, repeat = 0) => {
        let ex = await db.experiment.findFirst({ where: { projectId, gitSha: sha } });
        if (!ex) {
          ex = (await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: sha, onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats })).experiment;
          created.push(ex.id);
        }
        const r = await post(key, { ...caseTrace(ex.id, k, { output }), experiment: { id: ex.id, caseKey: k, repeat } });
        return (await r.json()).id as string;
      };
      const first = await evaluateTrace(judge, await answer("cache-1", "a", "same answer"));
      assert.equal(calls, 1);
      assert.equal(first.cached, undefined);
      assert.equal(first.reasoning, "call 1");

      const hit = await evaluateTrace(judge, await answer("cache-2", "a", "same answer"));
      assert.equal(calls, 1, "same evaluator, same prompt, other run: no model call");
      assert.equal(hit.cached, true);
      assert.deepEqual([hit.score, hit.passed, hit.reasoning, hit.usage!.costUsd], [first.score, first.passed, "call 1", 0]);
      await db.experiment.delete({ where: { id: created[0] } }); // at most 2 open runs per project

      await evaluateTrace(judge, await answer("cache-2", "b", "a different answer"));
      assert.equal(calls, 2, "a changed answer is judged");

      const edited = await db.evaluator.update({ where: { id: judge.id }, data: { config: { rubric: "Is it right? Be strict." } } });
      try {
        await evaluateTrace(edited, (await db.trace.findFirstOrThrow({ where: { experimentId: created[1], caseKey: "a" } })).id);
        assert.equal(calls, 3, "a changed rubric never hits an old verdict");
      } finally {
        await db.evaluator.update({ where: { id: judge.id }, data: { config: judge.config as object } });
      }

      // Repeats keep their own verdicts: repeat 1 of an identical answer is judged once, then cached.
      await evaluateTrace(judge, await answer("cache-r", "a", "same answer", 3, 1));
      assert.equal(calls, 4);
      const rep0 = await evaluateTrace(judge, await answer("cache-r", "a", "same answer", 3, 0));
      assert.equal(rep0.cached, true, "repeat 0 matches the single-answer runs' sample 0");
      assert.equal(calls, 4);

      const prod = await post(key, { name: "app.answer", input: "question a", output: "same answer", model: "m" });
      prodTraceId = (await prod.json()).id;
      await evaluateTrace(judge, prodTraceId!);
      assert.equal(calls, 5, "production traces are never served from the cache");

      const rows = await db.judgeCache.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } });
      assert.equal(rows.length, 4, "one entry per distinct (config, prompt, sample)");
      assert.equal(rows[0].hits, 2);
    } finally {
      setJudgeProviderForTests(null);
      await db.experiment.deleteMany({ where: { id: { in: created } } });
      if (prodTraceId) await db.trace.delete({ where: { id: prodTraceId } });
    }
  });

  test("scoring gives unused reserved judge calls back to the CI budget, once", async () => {
    const day = async () => (await db.$queryRaw<{ ciCalls: number }[]>`select "ciCalls" from "JudgeUsage" where "projectId" = ${projectId} and "day" = (now() at time zone 'utc')::date`)[0]?.ciCalls ?? 0;
    const before = await day();
    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "refund", onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 1 });
    assert.equal(await day(), before + 5);
    for (const k of ["a", "b", "c", "d"]) await post(key, caseTrace(experiment.id, k));
    await post(key, caseTrace(experiment.id, "e", { status: "error", output: "" }));
    await gate.sealExperiment(projectId, experiment.id);
    await settle(experiment.id, ["a", "b", "c", "d", "e"]);
    // Two judge verdicts came from the cache; e's judge run was skipped (the app failed).
    await db.evalRun.updateMany({ where: { trace: { experimentId: experiment.id, caseKey: { in: ["a", "b"] } }, evaluator: { name: "judge" } }, data: { cached: true } });
    await db.evalRun.updateMany({ where: { trace: { experimentId: experiment.id, caseKey: "e" }, evaluator: { name: "judge" } }, data: { status: "skipped", passed: null, score: null } });
    assert.equal(await gate.tryCompleteExperiment(experiment.id), true);
    await score.scoreExperiment(experiment.id);
    await score.scoreExperiment(experiment.id); // a retried score job finds it complete and does nothing
    const stats = (await gate.experimentView(projectId, experiment.id)).stats as unknown as { cacheHits: number; cacheHitRate: number; judgeCallsRefunded: number };
    assert.equal(stats.cacheHits, 2);
    assert.equal(stats.judgeCallsRefunded, 3, "5 reserved, 2 cached, 1 skipped: 2 may have reached the model");
    assert.equal(await day(), before + 2, "5 reserved, 3 returned, once");
  });

  test("repeats: budget times repeats, repeat index validated, seal lists missing answers, majority per case", async () => {
    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "rep", onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 3 });
    assert.equal(experiment.judgeCallsReserved, 15, "5 cases x 3 repeats x 1 judge");
    const answer = (k: string, r: number) => post(key, { ...caseTrace(experiment.id, k), experiment: { id: experiment.id, caseKey: k, repeat: r } });
    for (const r of [0, 1, 2]) assert.equal((await answer("a", r)).status, 202);
    assert.equal((await answer("a", 1)).status, 200, "the same answer twice is a duplicate");
    assert.equal((await answer("a", 3)).status, 422, "repeat out of range");
    await assert.rejects(gate.sealExperiment(projectId, experiment.id), (e: { status: number; details: { missing: string[] } }) =>
      e.status === 409 && e.details.missing.length === 12 && e.details.missing[0] === "b#0");
    for (const k of ["b", "c", "d", "e"]) for (const r of [0, 1, 2]) assert.equal((await answer(k, r)).status, 202);
    const sealed = await gate.sealExperiment(projectId, experiment.id);
    assert.equal(sealed.expectedRuns, 30);
    // d passes once in three (majority fail); e fails once in three (majority pass).
    await settle(experiment.id, (k, r) => (k === "d" ? r === 0 : k === "e" ? r !== 2 : true));
    assert.equal(await gate.tryCompleteExperiment(experiment.id), true);
    await score.scoreExperiment(experiment.id);
    const v = await gate.experimentView(projectId, experiment.id);
    const judge = (v.stats as unknown as import("./paired").GateStats).evaluators.find((e) => e.name === "judge")!;
    assert.equal(v.repeats, 3);
    assert.equal(v.baselineExperimentId, baseId, "a single-answer baseline compares with a three-answer run, case by case");
    assert.equal(judge.passed, 4);
    assert.equal(judge.paired!.regressions, 1);
    assert.equal(judge.repeatAgreement, 0.6);
  });

  test("experiment traces stay out of production views; the sweeper fails overdue runs", async () => {
    const { projectTraces } = await import("../project-data");
    assert.equal((await projectTraces(projectId)).total, 0);
    assert.equal((await projectTraces(projectId, { experiment: baseId })).total, 5);

    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "late", onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 1 });
    await db.experiment.update({ where: { id: experiment.id }, data: { deadlineAt: new Date(Date.now() - 1000) } });
    const v = await gate.experimentView(projectId, experiment.id);
    assert.equal(v.status, "failed");
    assert.match(v.error!, /before the run was sealed/);
    const retry = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "late", onDefaultBranch: false, timeoutSeconds: 600, force: false, repeats: 1 });
    assert.equal(retry.reused, false, "a failed run doesn't block a retry of the same commit");
    assert.notEqual(retry.experiment.id, experiment.id);
  });
});
