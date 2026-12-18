/**
 * evalgate: run your LLM app over a dataset in CI and gate the push on the result.
 *
 *   EVALGATE_API_KEY=… npx tsx cli/evalgate.ts run [--config evalgate.json] [--sha SHA]
 *     [--ref BRANCH] [--default-branch main] [--force] [--url https://…]
 *
 * For each case the CLI runs your `command` with the case input on stdin (and the full case
 * in EVALGATE_CASE_JSON). The command prints the answer on stdout: plain text, or one JSON
 * object with trace fields (output, model, promptTokens, completionTokens, metadata, spans —
 * e.g. a "retrieval" span with documents, for the RAG evaluators). Each answer is sent as a
 * trace; the project's evaluators named in the config judge it; the gate compares the result
 * with the minimum pass rates and with the last passing run on the default branch.
 *
 * Exit codes: 0 pass · 1 quality regression · 2 could not run (budget, timeout, API, an
 * evaluation that failed to run). The API key is read from EVALGATE_API_KEY and never printed.
 * Contract: docs/CI_GATE.md.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const EXIT = { pass: 0, fail: 1, error: 2 } as const;

const Config = z.object({
  url: z.string().url().optional(),
  dataset: z.object({ name: z.string().min(1), path: z.string().min(1) }),
  command: z.string().min(1),
  /** Trace name for the app's answers (default "evalgate.case"). */
  traceName: z.string().min(1).default("evalgate.case"),
  concurrency: z.number().int().min(1).max(16).default(4),
  caseTimeoutSeconds: z.number().int().min(1).max(600).default(120),
  timeoutSeconds: z.number().int().min(60).max(3600).default(900),
  /** "regression" (default): fail only on a significant, meaningful drop. "noninferiority": pass only when shown not worse. */
  mode: z.enum(["regression", "noninferiority"]).optional(),
  /** Error rate: false alarms (regression) or missed regressions (noninferiority). Default 0.05. */
  alpha: z.number().min(0.001).max(0.2).optional(),
  /** Smallest drop in pass rate that matters (default 0.05). */
  delta: z.number().min(0).max(0.5).optional(),
  /** Answer each case 1, 3 or 5 times; the gate uses each case's majority. Costs that many times more. */
  repeats: z.union([z.literal(1), z.literal(3), z.literal(5)]).default(1),
  evaluators: z.array(z.object({
    name: z.string().min(1),
    minPassRate: z.number().min(0).max(1).optional(),
    delta: z.number().min(0).max(0.5).optional(),
    maxDrop: z.number().min(0).max(0.5).optional(),
  })).min(1),
});
type Config = z.infer<typeof Config>;
type Case = { key: string; input: string; expected?: string; metadata?: Record<string, unknown> };

class Fatal extends Error {}

// ---- API ----------------------------------------------------------------------------------

function api(base: string, key: string) {
  return async function call<T = Record<string, unknown>>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: T }> {
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, ...(body !== undefined && { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (e) {
        if (attempt < 4) { await sleep(1000 * 2 ** attempt); continue; }
        throw new Fatal(`${method} ${path}: ${e instanceof Error ? e.message : e}`);
      }
      // Retry what is worth retrying; a 429 from experiment creation is the budget, not a rate.
      if ((res.status >= 500 || (res.status === 429 && path !== "/api/v1/experiments")) && attempt < 4) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      const json = (await res.json().catch(() => ({}))) as T;
      return { status: res.status, json };
    }
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function errorText(path: string, status: number, json: Record<string, unknown>) {
  const extra = json.missing ? ` (missing: ${(json.missing as string[]).slice(0, 10).join(", ")})`
    : json.available ? ` (this project has: ${(json.available as string[]).join(", ")})`
    : json.details ? ` ${JSON.stringify(json.details)}` : "";
  return `${path} -> ${status}: ${json.error ?? "error"}${extra}`;
}

// ---- running the app ----------------------------------------------------------------------

type Answer = { body: Record<string, unknown>; ok: boolean; ms: number; note?: string };

function runCase(cfg: Config, cwd: string, experimentId: string, c: Case, repeat: number): Promise<Answer> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(cfg.command, {
      cwd, shell: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, EVALGATE_API_KEY: "", EVALGATE_EXPERIMENT_ID: experimentId, EVALGATE_CASE_KEY: c.key, EVALGATE_REPEAT: String(repeat), EVALGATE_CASE_JSON: JSON.stringify(c) },
    });
    let out = "", err = "", timedOut = false;
    child.stdout.on("data", (d) => { if (out.length < 2_000_000) out += d; });
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, cfg.caseTimeoutSeconds * 1000);
    child.stdin.on("error", () => {});
    child.stdin.end(c.input);
    const base = { name: cfg.traceName, input: c.input, experiment: { id: experimentId, caseKey: c.key, repeat } };
    const failed = (note: string): Answer => ({
      ok: false, ms: Date.now() - started, note,
      body: { ...base, output: "", model: "unknown", status: "error", latencyMs: Date.now() - started, metadata: { error: note } },
    });
    child.on("error", (e) => { clearTimeout(timer); done(failed(`could not start the command: ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      if (timedOut) return done(failed(`timed out after ${cfg.caseTimeoutSeconds}s`));
      if (code !== 0) return done(failed(`exited with code ${code}${err.trim() ? `: ${err.trim().split("\n").slice(-3).join(" | ").slice(0, 500)}` : ""}`));
      const text = out.trim();
      if (text.startsWith("{")) {
        let obj: Record<string, unknown>;
        try { obj = JSON.parse(text); } catch { return done(failed("printed invalid JSON (print plain text, or one JSON object)")); }
        if (typeof obj.output !== "string") return done(failed('printed JSON without a string "output" field'));
        // The case's input, trace name and experiment tag come from the CLI, not the app.
        const fields = Object.fromEntries(Object.entries(obj).filter(([k]) => !["experiment", "input", "name"].includes(k)));
        return done({ ok: true, ms, body: { ...base, model: "unknown", latencyMs: ms, ...fields } });
      }
      done({ ok: true, ms, body: { ...base, output: text, model: "unknown", latencyMs: ms } });
    });
  });
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// ---- output -------------------------------------------------------------------------------

type Paired = { n: number; regressions: number; improvements: number; meanDiff: number; lower: number; upper: number; p: number; pAdjusted: number | null; mde: number | null };
type EvalStats = {
  name: string; status: string; passRate: number | null; passed: number; judged: number; skipped: number; errored: number; appErrors: number;
  minPassRate: number | null; delta: number; baselinePassRate: number | null; baselineNote: string | null;
  paired: Paired | null; repeatAgreement: number | null; icc: number | null; reasons: string[];
};
type Stats = {
  version?: number; mode: string; alpha: number; delta: number;
  verdict: string; summary: string; cases: number; baselineId: string | null; thresholdVerdict?: string;
  evaluators: EvalStats[];
  regressions: { key: string; evaluator: string; from: { score: number | null; traceId: string }; to: { score: number | null; traceId: string } }[];
  improvements: unknown[];
  judgeCalls?: number; judgeCostUsd?: number; appCostUsd?: number; durationMs?: number;
  cacheHits?: number; cacheHitRate?: number | null; judgeCallsRefunded?: number;
};
type View = {
  id: string; projectId: string; status: string; verdict: string | null; error: string | null;
  dataset: { name: string; version: string; cases: number };
  repeats?: number;
  progress: { answersPosted: number; answersExpected: number; evaluationsSettled: number; evaluationsExpected: number };
  posted?: { key: string; repeat: number }[]; stats: Stats | null; reused?: boolean; worker?: string;
};

const f2 = (x: number | null) => (x === null ? " n/a" : x.toFixed(2));
const sf = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(2)}`;
const usd = (x?: number) => (x === undefined ? "?" : `$${x < 0.01 ? x.toFixed(5) : x.toFixed(4)}`);
const pv = (p: number) => (p < 0.001 ? "<0.001" : p.toFixed(3));

function report(base: string, v: View) {
  const s = v.stats!;
  if (s.version !== 2) {
    // A verdict stored before the paired gate (reused for this commit): print it as stored.
    console.log(`\n  ${s.verdict.toUpperCase()}: ${s.summary}\n  ${base}/projects/${v.projectId}/traces?experiment=${v.id}\n`);
    return;
  }
  const rule = s.mode === "regression"
    ? `fail on a significant drop ≥ ${s.delta.toFixed(2)} (exact McNemar, Holm, α = ${s.alpha})`
    : `pass only if shown not worse by ${s.delta.toFixed(2)} (${Math.round((1 - s.alpha) * 100)}% paired-bootstrap lower bound)`;
  const lines = [
    "",
    `Eval Gate · ${v.dataset.name} (${v.dataset.cases} cases${(v.repeats ?? 1) > 1 ? ` × ${v.repeats} repeats` : ""}, version ${v.dataset.version}) · ${s.baselineId ? `baseline ${s.baselineId}` : "no baseline yet"}`,
    `  ${s.mode}: ${rule}`,
    "",
  ];
  const w = Math.max(...s.evaluators.map((e) => e.name.length));
  lines.push(`  ${"".padEnd(w)}  pass rate     change  ${s.mode === "regression" ? "  p (Holm)" : "     "}  interval        r/i    MDE`);
  for (const e of s.evaluators) {
    const trend = e.baselinePassRate !== null ? `${f2(e.baselinePassRate)} → ${f2(e.passRate)}` : `       ${f2(e.passRate)}`;
    const p = e.paired;
    // Left out of the Holm family: too few changed cases for any result to be significant.
    const untestable = p !== null && 0.5 ** (p.regressions + p.improvements) >= s.alpha;
    const cols = p
      ? `${sf(p.meanDiff).padStart(6)}  ${s.mode === "regression" ? (untestable ? "—" : pv(p.pAdjusted ?? p.p)).padStart(9) : "     "}  [${sf(p.lower)}, ${sf(p.upper)}]  ${`${p.regressions}/${p.improvements}`.padStart(5)}  ${p.mde === null ? " n/a" : p.mde.toFixed(2)}`
      : "     —";
    lines.push(`  ${e.name.padEnd(w)}  ${trend}  ${cols}  ${e.status.toUpperCase()}`);
    for (const r of e.reasons) lines.push(`  ${"".padEnd(w)}  ↳ ${r}`);
    if (s.baselineId && e.baselineNote) lines.push(`  ${"".padEnd(w)}  ↳ not compared: ${e.baselineNote}`);
    const counts = [e.skipped && `${e.skipped} skipped`, e.appErrors && `${e.appErrors} app errors`].filter(Boolean).join(", ");
    if (counts) lines.push(`  ${"".padEnd(w)}  ↳ ${counts}`);
    if (e.repeatAgreement !== null) lines.push(`  ${"".padEnd(w)}  ↳ repeats agreed on ${Math.round(e.repeatAgreement * 100)}% of cases${e.icc !== null ? `, ICC ${e.icc.toFixed(2)}` : ""}`);
  }
  lines.push(`  ${"".padEnd(w)}  r/i: cases that regressed / improved. MDE: smallest drop this run would catch 80% of the time.`);
  if (s.mode === "regression") lines.push(`  ${"".padEnd(w)}  p —: too few cases changed for any result to be significant at α = ${s.alpha}.`);
  if (s.regressions.length) {
    lines.push("", `  Regressed cases (${s.regressions.length}${s.improvements.length ? `, ${s.improvements.length} improved` : ""})`);
    for (const r of s.regressions.slice(0, 25)) {
      lines.push(`    ${r.key.padEnd(28)} ${r.evaluator.padEnd(w)}  pass → fail  ${f2(r.from.score)} → ${f2(r.to.score)}  ${base}/projects/${v.projectId}/traces/${r.to.traceId}`);
    }
    if (s.regressions.length > 25) lines.push(`    … and ${s.regressions.length - 25} more`);
  }
  lines.push(
    "",
    `  ${s.verdict.toUpperCase()}: ${s.summary}`,
    ...(s.thresholdVerdict && s.thresholdVerdict !== s.verdict ? [`  (a fixed ${s.delta.toFixed(2)} drop threshold would have said ${s.thresholdVerdict.toUpperCase()})`] : []),
    `  Judge calls ${s.judgeCalls ?? "?"}${s.cacheHits !== undefined ? ` · cache hits ${s.cacheHits}${s.cacheHitRate != null ? ` (${Math.round(s.cacheHitRate * 100)}%)` : ""}` : ""} · judges ${usd(s.judgeCostUsd)} · app ${usd(s.appCostUsd)} · ${s.durationMs !== undefined ? `${(s.durationMs / 1000).toFixed(0)} s` : ""}`,
    ...(s.judgeCallsRefunded ? [`  ${s.judgeCallsRefunded} reserved judge call${s.judgeCallsRefunded === 1 ? "" : "s"} not needed, returned to the CI budget`] : []),
    `  ${base}/projects/${v.projectId}/traces?experiment=${v.id}`,
    "",
  );
  console.log(lines.join("\n"));
}

// ---- main ---------------------------------------------------------------------------------

async function run(): Promise<number> {
  const { positionals, values: a } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string", default: "evalgate.json" }, sha: { type: "string" }, ref: { type: "string" },
      "default-branch": { type: "string" }, force: { type: "boolean", default: false }, url: { type: "string" },
    },
  });
  if (positionals[0] !== "run") throw new Fatal("usage: evalgate run [--config evalgate.json] [--sha SHA] [--ref BRANCH] [--default-branch main] [--force]");
  const key = process.env.EVALGATE_API_KEY;
  if (!key) throw new Fatal("set EVALGATE_API_KEY to a project API key (a CI secret)");

  const cfgPath = resolve(a.config!);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(cfgPath, "utf8")); } catch (e) { throw new Fatal(`can't read ${cfgPath}: ${e instanceof Error ? e.message : e}`); }
  const parsed = Config.safeParse(raw);
  if (!parsed.success) throw new Fatal(`${a.config}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const cfg = parsed.data;
  const cwd = dirname(cfgPath);
  const base = (a.url ?? process.env.EVALGATE_URL ?? cfg.url ?? "").replace(/\/$/, "");
  if (!base) throw new Fatal("set the platform URL: --url, EVALGATE_URL or \"url\" in the config");

  const cases: Case[] = readFileSync(resolve(cwd, cfg.dataset.path), "utf8").split(/\r?\n/).filter((l) => l.trim())
    .map((l, i) => { try { return JSON.parse(l); } catch { throw new Fatal(`${cfg.dataset.path}:${i + 1}: not valid JSON`); } });
  const call = api(base, key);
  const deadline = Date.now() + cfg.timeoutSeconds * 1000;

  const ds = await call<{ id: string; caseCount: number; created: boolean }>("POST", "/api/v1/datasets/versions", { name: cfg.dataset.name, cases });
  if (ds.status === 401) throw new Fatal("the API key was rejected (401)");
  if (ds.status >= 300) throw new Fatal(errorText("datasets/versions", ds.status, ds.json));

  const sha = a.sha ?? process.env.GITHUB_SHA;
  const ref = a.ref ?? process.env.GITHUB_REF_NAME;
  const onDefaultBranch = Boolean(a["default-branch"] && ref && ref === a["default-branch"]);
  const ex = await call<View>("POST", "/api/v1/experiments", {
    datasetVersionId: ds.json.id, gitSha: sha, gitRef: ref, repeats: cfg.repeats,
    gate: { evaluators: cfg.evaluators, ...(cfg.mode && { mode: cfg.mode }), ...(cfg.alpha !== undefined && { alpha: cfg.alpha }), ...(cfg.delta !== undefined && { delta: cfg.delta }) },
    onDefaultBranch, timeoutSeconds: cfg.timeoutSeconds, force: a.force,
  });
  if (ex.status >= 300) throw new Fatal(errorText("experiments", ex.status, ex.json as unknown as Record<string, unknown>));
  let v = ex.json;
  console.log(`evalgate: ${v.reused ? "reusing" : "started"} gate run ${v.id} · ${cases.length} cases${cfg.repeats > 1 ? ` × ${cfg.repeats}` : ""} · ${cfg.evaluators.length} evaluators${onDefaultBranch ? " · default branch (can become the baseline)" : ""}`);

  if (v.status === "running") {
    const done = new Set((v.posted ?? []).map((p) => `${p.key}#${p.repeat}`));
    const all = cases.flatMap((c) => Array.from({ length: cfg.repeats }, (_, r) => ({ c, r })));
    const todo = all.filter(({ c, r }) => !done.has(`${c.key}#${r}`));
    let n = done.size, appErrors = 0;
    const label = (c: Case, r: number) => (cfg.repeats > 1 ? `${c.key}#${r}` : c.key);
    await pool(todo, cfg.concurrency, async ({ c, r: rep }) => {
      if (Date.now() > deadline) throw new Fatal(`timed out after ${cfg.timeoutSeconds}s while running the app`);
      const ans = await runCase(cfg, cwd, v.id, c, rep);
      if (!ans.ok) appErrors++;
      const r = await call("POST", "/api/v1/traces", ans.body);
      if (r.status >= 300) throw new Fatal(`case ${label(c, rep)}: ${errorText("traces", r.status, r.json)}`);
      n++;
      console.log(`  [${String(n).padStart(String(all.length).length)}/${all.length}] ${label(c, rep)} ${ans.ok ? "ok" : `APP ERROR: ${ans.note}`} (${(ans.ms / 1000).toFixed(1)} s)`);
    });
    if (appErrors) console.log(`evalgate: the app failed on ${appErrors} answer${appErrors === 1 ? "" : "s"}; they count as failures`);
    const sealed = await call<View>("POST", `/api/v1/experiments/${v.id}/seal`);
    if (sealed.status >= 300) throw new Fatal(errorText("seal", sealed.status, sealed.json as unknown as Record<string, unknown>));
    v = sealed.json;
    console.log(`evalgate: all answers posted; judging${v.worker === "started" ? " (worker started)" : ""}…`);
  }

  let lastSettled = -1;
  while (v.status !== "complete" && v.status !== "failed") {
    if (Date.now() > deadline) throw new Fatal(`timed out after ${cfg.timeoutSeconds}s waiting for the verdict (${v.progress.evaluationsSettled}/${v.progress.evaluationsExpected} evaluations settled; the run continues on the server: ${base}/projects/${v.projectId}/traces?experiment=${v.id})`);
    await sleep(5000);
    const r = await call<View>("GET", `/api/v1/experiments/${v.id}`);
    if (r.status >= 300) throw new Fatal(errorText("experiments/:id", r.status, r.json as unknown as Record<string, unknown>));
    v = r.json;
    if (v.progress.evaluationsSettled !== lastSettled) {
      lastSettled = v.progress.evaluationsSettled;
      console.log(`  evaluations ${lastSettled}/${v.progress.evaluationsExpected}`);
    }
  }

  if (v.status === "failed") {
    console.log(`\nevalgate: the gate run failed: ${v.error}`);
    return EXIT.error;
  }
  report(base, v);
  return v.verdict === "pass" ? EXIT.pass : v.verdict === "fail" ? EXIT.fail : EXIT.error;
}

// exitCode rather than process.exit(): exiting while fetch's sockets are still closing
// aborts Node on Windows (libuv assertion) and loses the exit code.
run().then(
  (code) => { process.exitCode = code; },
  (e) => {
    console.error(`evalgate: ${e instanceof Fatal ? e.message : e instanceof Error ? e.stack : e}`);
    process.exitCode = EXIT.error;
  },
);
