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
  const RULES = { evaluators: [{ name: "judge", minPassRate: 0.6, maxDrop: 0.1 }, { name: "nonempty", minPassRate: 1 }] };

  const post = (k: string, body: unknown) => traces.POST(new NextRequest("http://test/api/v1/traces", {
    method: "POST", headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const caseTrace = (experimentId: string, caseKey: string, extra: Record<string, unknown> = {}) =>
    ({ name: "app.answer", input: `question ${caseKey}`, output: `answer ${caseKey}`, model: "m", experiment: { id: experimentId, caseKey }, ...extra });

  /** Settle every queued run of an experiment: the judge passes the cases in `pass`. */
  async function settle(experimentId: string, pass: string[]) {
    const runs = await db.evalRun.findMany({
      where: { trace: { experimentId } }, select: { id: true, trace: { select: { caseKey: true } }, evaluator: { select: { name: true } } },
    });
    for (const r of runs) {
      const passed = r.evaluator.name === "nonempty" || pass.includes(r.trace.caseKey!);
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
      gate.createExperiment(projectId, { datasetVersionId: versionId, gate: { evaluators: [{ name: "nope", minPassRate: 1 }] }, onDefaultBranch: false, timeoutSeconds: 600, force: false }),
      (e: InstanceType<typeof gate.GateError>) => e.status === 422 && /unknown evaluator: nope/.test(e.message) && (e.details!.available as string[]).includes("judge"),
    );
    const input = { datasetVersionId: versionId, gate: RULES, gitSha: "sha-budget", onDefaultBranch: false, timeoutSeconds: 600, force: false };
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
    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "base", onDefaultBranch: true, timeoutSeconds: 600, force: false });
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

  test("scoring against the baseline: a drop beyond maxDrop fails and names the regressed cases", async () => {
    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "pr", onDefaultBranch: false, timeoutSeconds: 600, force: false });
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
    const stats = v.stats as unknown as import("./threshold").GateStats;
    const judge = stats.evaluators.find((e) => e.name === "judge")!;
    assert.equal(judge.passRate, 0.6);
    assert.equal(judge.appErrors, 1);
    assert.equal(judge.status, "fail", "60% is at the minimum, but a 40-point drop exceeds maxDrop 10%");
    assert.deepEqual(stats.regressions.filter((r) => r.evaluator === "judge").map((r) => r.key), ["d", "e"]);
    assert.equal(stats.evaluators.find((e) => e.name === "nonempty")!.status, "fail", "the errored case fails every evaluator");
  });

  test("experiment traces stay out of production views; the sweeper fails overdue runs", async () => {
    const { projectTraces } = await import("../project-data");
    assert.equal((await projectTraces(projectId)).total, 0);
    assert.equal((await projectTraces(projectId, { experiment: baseId })).total, 5);

    const { experiment } = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "late", onDefaultBranch: false, timeoutSeconds: 600, force: false });
    await db.experiment.update({ where: { id: experiment.id }, data: { deadlineAt: new Date(Date.now() - 1000) } });
    const v = await gate.experimentView(projectId, experiment.id);
    assert.equal(v.status, "failed");
    assert.match(v.error!, /before the run was sealed/);
    const retry = await gate.createExperiment(projectId, { datasetVersionId: versionId, gate: RULES, gitSha: "late", onDefaultBranch: false, timeoutSeconds: 600, force: false });
    assert.equal(retry.reused, false, "a failed run doesn't block a retry of the same commit");
    assert.notEqual(retry.experiment.id, experiment.id);
  });
});
