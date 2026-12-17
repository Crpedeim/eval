/**
 * The CI gate's sample project: the help-center app in examples/helpcenter-app, gated on
 * groundedness, correctness against the reference answers, citations and non-empty output.
 *
 *   npx tsx scripts/gate-demo.ts setup                       project + evaluators (idempotent)
 *   BASE_URL=… npx tsx scripts/gate-demo.ts run v1 --main    run the CLI as a push to main
 *   BASE_URL=… npx tsx scripts/gate-demo.ts run v2-degraded  run it as a pull request
 *
 * `run` creates a temporary API key, hands it to the CLI only through its environment, and
 * deletes it afterwards; it exits with the CLI's exit code. The project lives in the demo
 * org; gate traces are kept out of the dashboards' production metrics.
 */
import "dotenv/config";
import { spawnSync } from "node:child_process";
import type { Prisma } from "../src/generated/prisma/client";
import { db } from "../src/lib/db";
import { generateApiKey, hashApiKey } from "../src/lib/api-key";
import { TEMPLATES } from "../src/lib/evaluators/templates";

const ORG_SLUG = "demo";
const PROJECT_NAME = "CI gate sample";
const EVALUATORS = ["rag-groundedness", "correctness", "rag-citations", "output-not-empty"];
const APP_DIR = "examples/helpcenter-app";

async function project() {
  const org = await db.organization.upsert({ where: { slug: ORG_SLUG }, update: {}, create: { slug: ORG_SLUG, name: "Demo" } });
  return (await db.project.findFirst({ where: { orgId: org.id, name: PROJECT_NAME } }))
    ?? db.project.create({ data: { orgId: org.id, name: PROJECT_NAME } });
}

async function setup() {
  const p = await project();
  for (const name of EVALUATORS) {
    const t = TEMPLATES.find((x) => x.name === name)!;
    // Scoped to a trace name production traffic never uses, so these only judge gate runs
    // (gate experiments pick evaluators by name, whatever their scope).
    const data = { type: t.type, config: t.config as Prisma.InputJsonValue, traceName: "gate-only", active: true };
    const existing = await db.evaluator.findFirst({ where: { projectId: p.id, name } });
    if (existing) await db.evaluator.update({ where: { id: existing.id }, data });
    else await db.evaluator.create({ data: { projectId: p.id, name, ...data } });
  }
  console.log(`GATE_PROJECT_ID=${p.id} (${EVALUATORS.length} evaluators)`);
}

async function run(variant: string, main: boolean) {
  const base = process.env.BASE_URL;
  if (!base) throw new Error("set BASE_URL to the web app");
  const p = await project();
  const { raw, hashedKey, prefix } = generateApiKey();
  const k = await db.apiKey.create({ data: { projectId: p.id, hashedKey, prefix, name: "gate-demo (temporary)" } });
  try {
    // A stand-in commit id per app version (a real CI passes $GITHUB_SHA).
    const sha = argValue("--sha") ?? `demo-${variant}`;
    const args = ["tsx", "../../cli/evalgate.ts", "run", "--url", base, "--sha", sha, "--ref", main ? "main" : `demo/${variant}`, "--default-branch", "main",
      ...(process.argv.includes("--force") ? ["--force"] : []),
      ...(argValue("--config") ? ["--config", argValue("--config")!] : [])];
    const r = spawnSync(process.execPath, [require.resolve("tsx/cli"), ...args.slice(1)], {
      cwd: APP_DIR, stdio: "inherit",
      env: { ...process.env, EVALGATE_API_KEY: raw, PROMPT_VARIANT: variant, DATABASE_URL: "", DIRECT_URL: "" },
    });
    return r.status ?? 2;
  } finally {
    await deleteKey(k.id, hashApiKey(raw));
  }
}

/**
 * Delete the temporary key, retrying: a long gate run leaves this process's pooled database
 * connections idle for minutes, and the server may close them, so the first query after the
 * run can fail with "Connection terminated unexpectedly" (seen on a 10-minute repeats run).
 */
async function deleteKey(id: string, hashedKey: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.apiKey.deleteMany({ where: { id } });
      if (await db.apiKey.findUnique({ where: { hashedKey } })) throw new Error("still present after delete");
      return;
    } catch (e) {
      if (attempt === 4) throw new Error(`temporary API key ${id} NOT deleted (${e instanceof Error ? e.message : e}); delete it by id`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

function argValue(flag: string) {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const [step, variant] = process.argv.slice(2);
(async () => {
  if (step === "setup") return setup().then(() => 0);
  if (step === "run" && variant) return run(variant, process.argv.includes("--main"));
  console.error("usage: gate-demo.ts setup | run <v1|v1-reworded|v2-degraded|v1-no-guard> [--main] [--sha ID] [--config FILE] [--force]");
  return 2;
})()
  .then(async (code) => { await db.$disconnect(); process.exitCode = code; })
  .catch(async (e) => { console.error(e instanceof Error ? e.message : e); await db.$disconnect(); process.exitCode = 2; });
