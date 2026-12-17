/**
 * Rescore completed gate runs with the paired gate, read-only: loads each run's stored
 * evaluations and its baseline, and prints what each decision rule says. No model calls,
 * nothing written. Use it to see how a rule change would have decided past runs.
 *
 *   DATABASE_URL=... npx tsx scripts/gate-rescore.ts <projectId> [--delta 0.05] [--alpha 0.05]
 */
import { db } from "../src/lib/db";
import { storedGate } from "../src/lib/gate/experiments";
import { pairedGate, type GateMode } from "../src/lib/gate/paired";
import { findBaseline, loadResults } from "../src/lib/gate/score";
import type { Baseline } from "../src/lib/gate/threshold";

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const projectId = process.argv[2];
  if (!projectId || projectId.startsWith("--")) throw new Error("usage: gate-rescore.ts <projectId> [--delta 0.05] [--alpha 0.05]");
  const alpha = Number(arg("--alpha") ?? 0.05), delta = Number(arg("--delta") ?? 0.05);
  const runs = await db.experiment.findMany({ where: { projectId, status: "complete" }, orderBy: { createdAt: "asc" } });
  for (const e of runs) {
    const gate = storedGate(e);
    const candidate = await loadResults(e.id, gate.evaluators);
    const b = await findBaseline(e, e.evaluatorHashes as Record<string, string>);
    const baseline: Baseline | null = b ? { id: b.id, hashes: b.evaluatorHashes as Record<string, string>, results: await loadResults(b.id, storedGate(b).evaluators) } : null;
    // Phase 1 runs stored each evaluator's maxDrop; rescore with one gate-wide delta.
    const rules = gate.evaluators.map((r) => ({ ...r, delta: undefined }));
    const score = (mode: GateMode) => pairedGate(rules, candidate, baseline, { mode, alpha, delta, seed: e.id, onDefaultBranch: e.onDefaultBranch });
    const reg = score("regression"), ni = score("noninferiority");
    console.log(`\n${e.gitSha ?? e.id}${e.onDefaultBranch ? " (default branch)" : ""} · repeats ${e.repeats} · baseline ${baseline?.id ?? "none"}`);
    console.log(`  stored: ${e.verdict} · fixed ${delta} drop: ${reg.thresholdVerdict} · regression: ${reg.verdict} · non-inferiority: ${ni.verdict}`);
    for (const [r, n] of reg.evaluators.map((x, k) => [x, ni.evaluators[k]] as const)) {
      const p = r.paired;
      console.log(`    ${r.name.padEnd(18)} ${r.baselinePassRate?.toFixed(2) ?? " n/a"} → ${r.passRate?.toFixed(2) ?? "n/a"}  ` + (p
        ? `r/i ${p.regressions}/${p.improvements}  p ${p.p.toPrecision(3)}  p(Holm) ${p.pAdjusted!.toPrecision(3)}  ` +
          `change ${p.meanDiff.toFixed(3)}  ${Math.round((1 - alpha) * 100)}% lower ${n.paired!.lower.toFixed(3)}  MDE ${p.mde?.toFixed(2) ?? "n/a"}  ${r.status}/${n.status}`
        : `not compared (${r.baselineNote})  ${r.status}/${n.status}`));
    }
  }
  await db.$disconnect();
}

main().catch(async (e) => { console.error(e); await db.$disconnect(); process.exitCode = 1; });
