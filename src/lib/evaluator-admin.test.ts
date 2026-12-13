/**
 * Integration tests for dashboard-managed evaluators, the daily judge limit and the RAG
 * evaluator runner, against a real Postgres. Like project-data.test.ts they only run against
 * TEST_DATABASE_URL / TEST_DIRECT_URL, never the DATABASE_URL in .env, and delete what they
 * create. No model is called: the judge tests stop at the limit or skip before the call.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

const HAS_DB = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_DIRECT_URL);
if (HAS_DB) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.DIRECT_URL = process.env.TEST_DIRECT_URL;
}

describe("dashboard evaluators, judge limit, RAG runner", { skip: !HAS_DB && "set TEST_DATABASE_URL and TEST_DIRECT_URL to a test database" }, () => {
  let db: typeof import("./db").db;
  let admin: typeof import("./evaluator-admin");
  let usage: typeof import("./judge-usage");
  let run: typeof import("./evaluators/run");
  let enqueue: typeof import("./enqueue-evals");
  let orgId: string, projectId: string, otherProjectId: string;
  let ragTraceId: string, plainTraceId: string, foreignTraceId: string;

  const judge = (name: string, extra: Record<string, unknown> = {}) => ({ name, type: "llm_judge", config: { rubric: "Is it right?", ...extra } });
  const citations = { name: "cites", type: "assertion", config: { rule: "citations_valid" } };

  before(async () => {
    ({ db } = await import("./db"));
    admin = await import("./evaluator-admin");
    usage = await import("./judge-usage");
    run = await import("./evaluators/run");
    enqueue = await import("./enqueue-evals");
    const org = await db.organization.create({ data: { name: "ea-test", slug: `ea-test-${Date.now()}` } });
    orgId = org.id;
    projectId = (await db.project.create({ data: { orgId, name: "P" } })).id;
    otherProjectId = (await db.project.create({ data: { orgId, name: "Other" } })).id;
    ragTraceId = (await db.trace.create({
      data: {
        projectId, name: "qa", input: "raw", output: "Refunds take 5 days [1].", model: "m",
        metadata: { question: "How long do refunds take?" },
        spans: { create: [{ name: "search", kind: "retrieval", startedAt: new Date(), latencyMs: 5, metadata: { documents: [{ content: "Refunds take 5 business days." }] } }] },
      },
    })).id;
    plainTraceId = (await db.trace.create({ data: { projectId, name: "chat", input: "hi", output: "hello", model: "m" } })).id;
    foreignTraceId = (await db.trace.create({ data: { projectId: otherProjectId, name: "qa", input: "x", output: "y", model: "m" } })).id;
  });

  after(async () => {
    if (!HAS_DB) return;
    await db.organization.delete({ where: { id: orgId } });
    await db.$disconnect();
    // enqueueEvalRuns started pg-boss; stop it so the test process can exit
    const { getBoss } = await import("./queue");
    await (await getBoss()).stop({ graceful: false, timeout: 2000 });
  });

  test("create validates the config, applies defaults, and enforces unique names", async () => {
    await assert.rejects(admin.createEvaluator(projectId, judge("bad", { rubric: "" })), /rubric/);
    await assert.rejects(admin.createEvaluator(projectId, { name: "has space", type: "assertion", config: { rule: "non_empty" } }), /letters, digits/);
    await assert.rejects(admin.createEvaluator(projectId, { name: "re", type: "assertion", config: { rule: "regex", value: "(a+)+" } }), /nested quantifiers/);
    const e = await admin.createEvaluator(projectId, judge("polite"));
    const row = await db.evaluator.findUniqueOrThrow({ where: { id: e.id } });
    assert.deepEqual(row.config, { rubric: "Is it right?", threshold: 0.7, model: "flash", inputs: "io", mode: "rubric" });
    await assert.rejects(admin.createEvaluator(projectId, judge("Polite")), /already exists/);
  });

  test("update and pause stay inside the project; type can't change", async () => {
    const e = await admin.createEvaluator(projectId, judge("editable"));
    await admin.updateEvaluator(projectId, e.id, judge("edited", { threshold: 0.9, model: "pro" }));
    const row = await db.evaluator.findUniqueOrThrow({ where: { id: e.id } });
    assert.equal(row.name, "edited");
    assert.equal((row.config as { model: string }).model, "pro");
    await assert.rejects(admin.updateEvaluator(projectId, e.id, { name: "edited", type: "assertion", config: { rule: "non_empty" } }), /type/);
    await assert.rejects(admin.updateEvaluator(otherProjectId, e.id, judge("x")), /not found/);
    await assert.rejects(admin.setEvaluatorActive(otherProjectId, e.id, false), /not found/);
    await assert.rejects(admin.deleteEvaluator(otherProjectId, e.id), /not found/);
    await admin.setEvaluatorActive(projectId, e.id, false);
    assert.equal((await db.evaluator.findUniqueOrThrow({ where: { id: e.id } })).active, false);
    await admin.deleteEvaluator(projectId, e.id);
    assert.equal(await db.evaluator.count({ where: { id: e.id } }), 0);
  });

  test("a project has at most MAX_EVALUATORS evaluators", async () => {
    const have = await db.evaluator.count({ where: { projectId } });
    for (let i = have; i < admin.MAX_EVALUATORS; i++) {
      await admin.createEvaluator(projectId, { name: `fill-${i}`, type: "assertion", config: { rule: "non_empty" } });
    }
    await assert.rejects(admin.createEvaluator(projectId, { name: "one-too-many", type: "assertion", config: { rule: "non_empty" } }), /at most 8/);
    await db.evaluator.deleteMany({ where: { projectId, name: { startsWith: "fill-" } } });
  });

  test("the daily judge limit is atomic and never overshoots", async () => {
    process.env.JUDGE_DAILY_LIMIT = "5";
    const results = await Promise.all(Array.from({ length: 12 }, () => usage.reserveJudgeCall(otherProjectId)));
    assert.equal(results.filter(Boolean).length, 5);
    assert.deepEqual(await usage.judgeUsageToday(otherProjectId), { used: 5, limit: 5 });
    process.env.JUDGE_LIMIT_EXEMPT_PROJECTS = `x,${otherProjectId}`;
    assert.equal(await usage.reserveJudgeCall(otherProjectId), true);
    assert.deepEqual(await usage.judgeUsageToday(otherProjectId), { used: 6, limit: null });
    delete process.env.JUDGE_LIMIT_EXEMPT_PROJECTS;
    delete process.env.JUDGE_DAILY_LIMIT;
  });

  test("the runner skips at the limit before calling the model", async () => {
    process.env.JUDGE_DAILY_LIMIT = "0";
    await assert.rejects(run.evaluateTrace({ type: "llm_judge", config: { rubric: "r" }, projectId }, plainTraceId), (e: Error) => e.message === run.LIMIT_REACHED);
    delete process.env.JUDGE_DAILY_LIMIT;
  });

  test("RAG evaluators read passages from retrieval spans, and skip traces without them", async () => {
    const ok = await run.evaluateTrace({ type: "assertion", config: { rule: "citations_valid" }, projectId }, ragTraceId);
    assert.deepEqual(ok, { score: 1, passed: true, reasoning: "cites [1] of 1 retrieved passages" });
    await assert.rejects(run.evaluateTrace({ type: "assertion", config: { rule: "citations_valid" }, projectId }, plainTraceId), (e: Error) => e.message === run.NO_PASSAGES);
    await assert.rejects(run.evaluateTrace({ type: "assertion", config: { rule: "non_empty" }, projectId }, foreignTraceId), /different projects/);
  });

  test("test runs report skips and refuse traces from other projects", async () => {
    const out = await admin.testEvaluator(projectId, citations, plainTraceId);
    assert.deepEqual(out, { kind: "skipped", reason: run.NO_PASSAGES });
    await assert.rejects(admin.testEvaluator(projectId, citations, foreignTraceId), /not found/);
    const choices = await admin.testTraceChoices(projectId);
    assert.deepEqual(choices.map((c) => [c.id, c.hasPassages]).sort(), [[plainTraceId, false], [ragTraceId, true]].sort());
  });

  test("RAG evaluators are queued only for traces with passages; backfill picks those traces", async () => {
    const e = await admin.createEvaluator(projectId, citations, { backfill: true });
    assert.equal(e.queued, 1);
    const runs = await db.evalRun.findMany({ where: { evaluatorId: e.id }, select: { traceId: true, status: true } });
    assert.deepEqual(runs, [{ traceId: ragTraceId, status: "queued" }]);

    const t = await db.trace.create({ data: { projectId, name: "chat", input: "a", output: "b", model: "m" } });
    const queued = await db.$transaction((tx) => enqueue.createEvalRunsAndEnqueue(tx, t.id, projectId, "chat", false));
    const queuedFor = await db.evalRun.findMany({ where: { traceId: t.id }, select: { evaluator: { select: { name: true } } } });
    assert.equal(queued, queuedFor.length);
    assert.ok(!queuedFor.some((r) => r.evaluator.name === "cites"), "citations check must not be queued without passages");
    assert.ok(queuedFor.some((r) => r.evaluator.name === "polite"), "ordinary judges are still queued");

    // re-queueing an existing pair creates nothing
    assert.equal(await db.$transaction((tx) => enqueue.enqueueEvalRuns(tx, projectId, [{ traceId: ragTraceId, evaluatorId: e.id }])), 0);
    await db.$executeRaw`delete from pgboss.job where data->>'projectId' = ${projectId}`;
  });
});
