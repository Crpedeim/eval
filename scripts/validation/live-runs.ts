/**
 * Validation harness, step 3 input: dump completed live gate runs for the reality check.
 * Read-only. Per run and case: each evaluator's verdict, whether it came from the judge cache,
 * and a short hash of the answer (to see which answers changed between runs; no text stored).
 *
 *   DATABASE_URL=... npx tsx scripts/validation/live-runs.ts --project <id> --sha a,b,c
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { db } from "../../src/lib/db";

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const projectId = arg("--project"), shas = arg("--sha")?.split(",");
  if (!projectId || !shas?.length) throw new Error("usage: live-runs.ts --project ID --sha a,b,c");
  const runs = await db.experiment.findMany({
    where: { projectId, gitSha: { in: shas }, status: "complete", repeats: 1 }, orderBy: { createdAt: "asc" },
    select: { id: true, gitSha: true, createdAt: true, datasetVersionId: true },
  });
  const out = [];
  for (const r of runs) {
    const traces = await db.trace.findMany({
      where: { experimentId: r.id }, orderBy: { caseKey: "asc" },
      select: { caseKey: true, output: true, status: true, evalRuns: { select: { status: true, passed: true, cached: true, evaluator: { select: { name: true } } } } },
    });
    out.push({
      id: r.id, sha: r.gitSha, createdAt: r.createdAt, datasetVersionId: r.datasetVersionId,
      cases: Object.fromEntries(traces.map((t) => [t.caseKey!, {
        answer: createHash("sha256").update(t.output).digest("hex").slice(0, 12), appError: t.status === "error",
        verdicts: Object.fromEntries(t.evalRuns.filter((e) => e.status === "done").map((e) => [e.evaluator.name, { passed: e.passed, cached: e.cached }])),
      }])),
    });
  }
  mkdirSync("data/validation", { recursive: true });
  writeFileSync("data/validation/live-runs.json", JSON.stringify(out, null, 1) + "\n");
  console.log(`wrote data/validation/live-runs.json · ${out.length} runs: ${out.map((r) => r.sha).join(", ")}`);
  await db.$disconnect();
}

main().catch(async (e) => { console.error(e); await db.$disconnect(); process.exitCode = 1; });
