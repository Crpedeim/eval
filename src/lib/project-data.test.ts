/**
 * Integration tests for the page read models against a real Postgres. Like retrieval.test.ts,
 * they only run against a database named for tests (TEST_DATABASE_URL / TEST_DIRECT_URL),
 * never the DATABASE_URL in .env, and they delete what they create.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

const HAS_DB = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_DIRECT_URL);
if (HAS_DB) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.DIRECT_URL = process.env.TEST_DIRECT_URL;
}

const DAY = 86_400_000;

describe("project read models", { skip: !HAS_DB && "set TEST_DATABASE_URL and TEST_DIRECT_URL to a test database" }, () => {
  let db: typeof import("./db").db;
  let data: typeof import("./project-data");
  let orgId: string, projectId: string, otherProjectId: string;
  const until = new Date("2026-12-10T12:00:00Z");
  const ids: Record<string, string> = {};

  before(async () => {
    ({ db } = await import("./db"));
    data = await import("./project-data");
    const org = await db.organization.create({ data: { name: "pd-test", slug: `pd-test-${Date.now()}` } });
    orgId = org.id;
    projectId = (await db.project.create({ data: { orgId, name: "P" } })).id;
    otherProjectId = (await db.project.create({ data: { orgId, name: "Other" } })).id;
    const judge = await db.evaluator.create({ data: { projectId, name: "judge", type: "llm_judge", config: { rubric: "r", threshold: 0.7 } } });
    const regex = await db.evaluator.create({ data: { projectId, name: "regex", type: "assertion", config: { rule: "non_empty" } } });

    // current window (7 days ending at `until`): 3 traces; previous window: 1 trace
    const mk = async (key: string, name: string, at: Date, cost: number, latencyMs: number, runs: [string, string, boolean | null, number | null][]) => {
      const t = await db.trace.create({
        data: { projectId, name, input: "in", output: "out", model: key === "t3" ? "m2" : "m1", costUsd: cost, latencyMs, promptTokens: 10, completionTokens: 5, createdAt: at },
      });
      ids[key] = t.id;
      for (const [evaluatorId, status, passed, score] of runs) {
        await db.evalRun.create({
          data: { traceId: t.id, evaluatorId, status: status as "done" | "failed" | "queued", passed, score, createdAt: at, updatedAt: at, costUsd: evaluatorId === judge.id && status === "done" ? 0.001 : null },
        });
      }
    };
    await mk("t1", "summarize", new Date(until.getTime() - 1 * DAY), 0.01, 100, [[judge.id, "done", true, 0.9], [regex.id, "done", true, 1]]);
    await mk("t2", "summarize", new Date(until.getTime() - 2 * DAY), 0.02, 300, [[judge.id, "done", false, 0.3], [regex.id, "done", true, 1]]);
    await mk("t3", "triage.run", new Date(until.getTime() - 3 * DAY), 0.03, 500, [[judge.id, "failed", null, null], [regex.id, "queued", null, null]]);
    await mk("old", "summarize", new Date(until.getTime() - 9 * DAY), 0.05, 200, [[judge.id, "done", true, 1]]);
    // a later trace outside the window, which `until` must exclude
    await mk("future", "summarize", new Date(until.getTime() + 1 * DAY), 9, 9, []);
    ids.foreign = (await db.trace.create({ data: { projectId: otherProjectId, name: "x", input: "", output: "", model: "m1" } })).id;
  });

  after(async () => {
    if (!HAS_DB) return;
    await db.organization.delete({ where: { id: orgId } });
    await db.$disconnect();
  });

  test("overview: totals for the window, previous window for deltas, `until` respected", async () => {
    const o = await data.projectOverview(projectId, { days: 7, until });
    assert.equal(o.series.length, 7);
    assert.equal(o.totals.traces, 3);
    assert.ok(Math.abs(o.totals.costUsd - 0.06) < 1e-9);
    assert.equal(o.previous.traces, 1);
    // settled judge+regex in window: t1 2 pass, t2 1 pass + 1 fail -> 3/4
    assert.equal(o.totals.passRate, 0.75);
    assert.equal(o.previous.passRate, 1);
    assert.equal(o.totals.p50, 300);
    assert.deepEqual(o.failures.map((f) => [f.traceId, f.evaluator, f.status]).sort(), [[ids.t2, "judge", "done"], [ids.t3, "judge", "failed"]].sort());
  });

  test("traces: result filters, search, models, project isolation", async () => {
    const all = await data.projectTraces(projectId, {});
    assert.equal(all.total, 5);
    assert.deepEqual(all.models, ["m1", "m2"]);
    const by = async (result: "pass" | "fail" | "error" | "pending") => (await data.projectTraces(projectId, { result })).rows.map((r) => r.id).sort();
    assert.deepEqual(await by("pass"), [ids.old, ids.t1].sort());
    assert.deepEqual(await by("fail"), [ids.t2]);
    assert.deepEqual(await by("error"), [ids.t3]);
    assert.deepEqual(await by("pending"), [ids.t3]);
    assert.deepEqual((await data.projectTraces(projectId, { q: "TRIAGE" })).rows.map((r) => r.id), [ids.t3]);
    assert.deepEqual((await data.projectTraces(projectId, { q: ids.t1 })).rows.map((r) => r.id), [ids.t1]);
    const t2 = (await data.projectTraces(projectId, { q: ids.t2 })).rows[0];
    assert.deepEqual(t2.evals.map((e) => [e.evaluator, e.passed]), [["judge", false], ["regex", true]]);
  });

  test("trace detail is scoped to its project", async () => {
    const t = await data.traceDetail(projectId, ids.t2);
    assert.ok(t);
    assert.equal(t.evals.find((e) => e.evaluator === "judge")?.threshold, 0.7);
    assert.equal(t.evals.find((e) => e.evaluator === "regex")?.threshold, null);
    assert.equal(await data.traceDetail(projectId, ids.foreign), null);
    assert.equal(await data.traceDetail(otherProjectId, ids.t2), null);
  });

  test("evaluations: per-evaluator stats, judge cost and daily trend", async () => {
    const e = await data.evaluationsOverview(projectId, { days: 7, until });
    const judge = e.evaluators.find((x) => x.name === "judge")!;
    assert.equal(judge.stats?.passed, 1);
    assert.equal(judge.stats?.failed, 1);
    assert.equal(judge.stats?.errored, 1);
    assert.ok(Math.abs((judge.stats?.costUsd ?? 0) - 0.002) < 1e-9);
    assert.deepEqual(judge.trend.map((p) => p.passRate), [null, 0, 1]); // day -3 only errored (gap), day -2 failed, day -1 passed
  });

  test("project cards: 7-day totals and a 14-day sparkline per project", async () => {
    const cards = await data.projectCards([{ id: projectId, name: "P", createdAt: new Date() }, { id: otherProjectId, name: "Other", createdAt: new Date() }]);
    assert.equal(cards.length, 2);
    assert.equal(cards[0].spark.length, 14);
    assert.equal(cards[1].traces7d, 1);
  });
});
