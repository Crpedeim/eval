# Eval Gate: benchmark every push of an LLM app

When a change to an LLM app is pushed, CI runs **the real app** over a fixed dataset. Every
answer is sent as a trace and judged by the project's evaluators. The push passes or fails
the gate.

This plan updates the two drafts (`eval-gate-extension-plan.md`, `eval-gate-18-day-plan.md`)
for the platform as it is now. They were written before these features existed:
- the trace API takes retrieved passages, so RAG apps can be judged;
- custom judges, with Flash or Pro;
- a daily judge limit;
- Cloud Run, where the worker runs as a drain job every 15 minutes.

Decisions (agreed):
- **What runs:** the user's real app, through its own command, rather than a prompt file.
  This tests retrieval, tools and prompts together, in any language.
- **Pass rule:** Phase 1 uses thresholds: a minimum pass rate per evaluator, plus a maximum
  drop compared with the last passing run on `main`. Phase 2 replaces the drop check with the
  paired statistical test. The threshold gate stays as the comparison in the A/A validation.
- **Budget:** gate runs have their own daily judge budget per project. The whole run's judge
  calls are reserved before it starts. If they don't fit, the CLI exits with code 2 ("could
  not run"), never with a half-judged verdict.

---

## Roadmap

| Phase | What it adds | Done when |
|---|---|---|
| **1. Gate end to end** (done, 2026-12-16) | Datasets, experiments, the CLI that runs your app, threshold verdicts, exit codes, immediate worker start | A push of the sample app gives pass / pass / fail for v1 / reworded / degraded from a terminal, against the live site |
| **2. Paired statistical gate** (done, 2026-12-17) | Judge repeats, exact McNemar on discordant cases, paired bootstrap, regression and non-inferiority modes, Holm vs intersection-union, minimum detectable effect | Fixtures with a known regression fail, and without one pass; the max-drop rule is retired |
| **3. Judge cache** (done, 2026-12-18) | Content-addressed per project (evaluator config hash, judge model, input, output, expected); a `cached` flag; hit rate | Re-running an unchanged app makes 0 judge calls |
| **4. Validation harness** (done on one dataset, 2026-12-18) | Noise model (each case judged 8×), simulated A/A for threshold vs unpaired vs paired, power with injected regressions (unpaired → paired → paired + cache), check against live runs | Every resume number is measured |
| 5. CI integration | GitHub Action, PR comment with per-case regressions, demo repo with three real PRs, Experiments page in the dashboard | Three PRs show green / red (cases named) / green with 0 judge calls |
| 6. Stretch | Sequential early stopping (truncated SPRT), prompt-file mode, judge-drift re-judging, provider token buckets | — |

The correction from the 18-day plan still holds. The paired test is already calibrated, so
the cache does not meaningfully lower its false-alarm rate. What the cache raises is
**power**.

---

## Phase 1: the gate end to end

### How a user sets it up

Three files go in their repository:

```
evalgate.json          # which dataset, which command, which evaluators, thresholds
evals/support.jsonl    # one case per line: {"key","input","expected"?,"metadata"?}
answer.(js|py|sh)      # their app's entry point, or any command
```

```json
{
  "dataset": { "name": "support-qa", "path": "evals/support.jsonl" },
  "command": "node answer.js",
  "concurrency": 4,
  "timeoutSeconds": 900,
  "evaluators": [
    { "name": "rag-groundedness", "minPassRate": 0.85, "maxDrop": 0.05 },
    { "name": "correctness",      "minPassRate": 0.80, "maxDrop": 0.05 },
    { "name": "output-not-empty", "minPassRate": 1.0 }
  ]
}
```

CI runs one command, with the project API key in a CI secret:

```bash
EVALGATE_API_KEY=*** npx tsx cli/evalgate.ts run --sha "$GITHUB_SHA" --ref "$GITHUB_REF_NAME" \
  --default-branch "$DEFAULT_BRANCH"
```

### What the command contract is

- The CLI runs the command once per case. The case input goes on **stdin**. The full case is
  in `EVALGATE_CASE_JSON`, and `EVALGATE_CASE_KEY` / `EVALGATE_EXPERIMENT_ID` are set.
- **stdout** is either plain text (the answer) or one JSON object with the trace fields the
  API already accepts: `output`, `model`, tokens, `latencyMs`, `metadata`, and `spans`
  (including a `retrieval` span with `documents`). RAG apps therefore get groundedness,
  context relevance and citations with no extra work.
- A non-zero exit or a timeout becomes a trace with `status: "error"`. It counts as a failed
  case for every evaluator, because a crash is a quality failure of the app.

### Flow

```
CLI                                   web (API key auth)                 worker (drain job)
read evalgate.json + JSONL
POST /api/v1/datasets/versions  ───>  hash cases; same hash → same version
POST /api/v1/experiments        ───>  idempotency key; reserve judge budget
                                      (all or nothing); find baseline;
                                 <──  {id, cases, reused?}
run command per case (N at a time)
POST /api/v1/traces + experiment ───> store trace, queue only the gate's
                                      evaluators (same transaction)
POST /api/v1/experiments/:id/seal ──> all cases present? expectedRuns;
                                      start the drain job now ─────────>  judge runs
                                                                          each settle: count terminal
                                                                          runs; CAS sealed→scoring (once)
                                                                          score job → verdict, stats
poll GET /api/v1/experiments/:id  <──  status / verdict / per-case table
print table; exit 0 / 1 / 2
```

### Steps (commit after each one)

**1. Schema and migration.** All additive and nullable, so production traces are untouched.
- `Dataset(projectId, name)`, unique per project.
- `DatasetVersion(datasetId, contentHash, caseCount)`, immutable, unique `(datasetId, contentHash)`.
- `DatasetCase(versionId, key, input, expected?, metadata?)`, unique `(versionId, key)`.
  The `key` is the pairing key across versions.
- `Experiment`:
  - `projectId`, `datasetVersionId`, `gitSha`, `gitRef`, `onDefaultBranch`;
  - `idempotencyKey` (unique);
  - `status` (running | sealed | scoring | complete | failed), `expectedRuns`, `deadlineAt`;
  - `gateConfig` (a JSON snapshot) and `evaluatorHashes` (name → config hash);
  - `baselineExperimentId?`, `verdict?` (pass | fail | inconclusive), `stats?`, `error?`;
  - `judgeCallsReserved`, `costUsd`, `completedAt`.
- `Trace` gains `experimentId?`, `caseKey?`, `repeatIndex?` (default 0, used in Phase 2),
  with unique `(experimentId, caseKey, repeatIndex)`. A re-posted case returns the existing
  trace instead of a duplicate.
- `EvalRun` gains `configHash?`, the evaluator config it ran under.
- `JudgeUsage` gains `ciCalls`. `CI_JUDGE_DAILY_LIMIT` sets the default limit (proposed: 600,
  your call); `JUDGE_LIMIT_EXEMPT_PROJECTS` also exempts projects from it.
- Back up first, and check row counts before and after, as for the last migration.

**2. Datasets.** `src/lib/datasets.ts`:
- Validation: at most 200 cases, key `^[A-Za-z0-9._-]{1,80}$`, input at most 20k characters,
  no duplicate keys.
- Canonical hash: sha256 over the cases sorted by key.
- `POST /api/v1/datasets/versions` is idempotent: importing the same file twice returns one
  version.

**3. Experiment creation.** `POST /api/v1/experiments` (`src/lib/experiments.ts`):
- **Evaluators.** The gate's evaluators are resolved by name in the key's project. An unknown
  name returns 422 listing the valid ones. Each evaluator's config hash is computed.
- **Idempotency.** `idempotencyKey = sha256(datasetVersionId | gitSha | gateConfigHash |
  evaluatorHashes)`. A CI re-run returns the same experiment. If it is complete, the CLI
  prints the stored verdict and spends nothing. `--force` adds a nonce.
- **Budget.** Reserve `cases × judge evaluators` in one atomic statement
  (`update … set "ciCalls" = "ciCalls" + n where "ciCalls" + n <= limit returning`). If it
  doesn't fit: 429 with `{needed, remaining}`, and the CLI exits 2. Assertions cost nothing
  and are not counted.
- **Baseline.** The latest experiment that is `complete` with verdict `pass`,
  `onDefaultBranch`, on the same dataset version and with identical evaluator hashes. Only
  passing runs become baselines, so one bad merge can't lower the bar. With no baseline, only
  the minimum pass rates apply, and the output says so.
- **Limits.** At most 2 open experiments per project. The deadline is the timeout plus a
  margin.

**4. Tagged traces.** `POST /api/v1/traces` accepts `experiment: {id, caseKey}`:
- **Checks:** the experiment is in the same project and `running`, and `caseKey` is in its
  dataset version. Otherwise 404 or 409. The trace stores `metadata.expected` from the case,
  so correctness judges see the reference.
- **Which evaluators:** only the gate's evaluators are queued, using the same transactional
  `enqueueEvalRuns`, and each EvalRun records its `configHash`. The project's ordinary
  evaluators do not run on experiment traces.
- **Judge budget:** the worker skips the per-call 200/day reservation for experiment runs,
  because the experiment reserved its calls up front.
- **Dashboard:** experiment traces are excluded from production metrics (the overview,
  evaluator pass rates, the traces list by default). Their trace pages still open, so the
  CLI can link to each regressed case.

**5. Seal, completion and the immediate worker start.**
- **Seal.** `POST /experiments/:id/seal` checks every case has a trace; otherwise 409 lists
  the missing keys. It sets `expectedRuns` and `sealed`.
- **Completion.** After each EvalRun of an experiment trace settles, the worker counts
  terminal runs with a query, not a counter. At `expectedRuns` it claims `sealed → scoring`
  with `updateMany … where status = 'sealed'`. Only one worker wins, and that one queues
  `experiment-score`. Seal also runs the same check, in case the last run settled before
  the seal.
- **Starting the worker now, not at the next 15-minute run.**
  - On seal, the web service starts the `eval-drain` job through the Cloud Run Jobs API. It
    uses its runtime identity, which already has `run.invoker` on that job.
  - The start is debounced through a one-row table: at most one request per 30 s.
  - In drain mode, the worker does not idle-exit while any experiment is `sealed` or
    `scoring` (it is still capped at `WORKER_MAX_SECONDS`).
  - Locally, or with the worker pool on, the trigger is a no-op (`DRAIN_TRIGGER_JOB` is unset).
- **Sweeper.** Each drain run, and each `GET` of an overdue experiment, marks experiments
  past `deadlineAt` as `failed`, recording how many runs finished. A dead-lettered job then
  produces exit 2 with a reason, instead of a hung CI.

**6. Scoring (the threshold gate).** `src/lib/gate/threshold.ts` is pure and unit-tested.
For each evaluator:
- pass rate = passed / judged, with errored-app cases counted as fails;
- `skipped` runs (for example, a RAG judge on a case without passages) are reported, not
  counted;
- **FAIL** if the pass rate < `minPassRate`, or if there is a baseline and
  `candidate − baseline < −maxDrop`;
- any eval run that `failed` (infrastructure) makes the verdict **inconclusive**, giving
  exit 2.

Paired by `caseKey`, the stats JSON lists:
- **regressions** (pass → fail, with both scores and trace ids);
- **improvements**;
- cost, judge calls, duration.

**7. The CLI.** `cli/evalgate.ts` (run with `npx tsx`; publishing to npm comes in Phase 5):
- reads the config and the dataset, then runs the case commands with bounded concurrency
  and a per-case timeout;
- posts traces with retries;
- seals, then polls every 5 s;
- prints the table (below) and exits:
  - `0`: pass;
  - `1`: quality regression;
  - `2`: could not run (budget, timeout, API down, an errored evaluation, missing cases).

The API key comes only from `EVALGATE_API_KEY` and is never printed.

```
Eval Gate · support-qa (40 cases, version 3f2a9c) · baseline exp_8fk2 (main @ 1a2b3c4)

  rag-groundedness   0.93 → 0.78   min 0.85   drop −0.15 > 0.05     FAIL
  correctness        0.88 → 0.85   min 0.80   drop −0.03            pass
  output-not-empty   1.00 → 1.00   min 1.00                         pass

  Regressions (6 cases, 1 improvement)
    refund-window-annual   pass → fail   1.00 → 0.20   …/traces/cm…
    …
  Judge calls 80 · cost $… · 2m 41s · https://…/projects/…/traces?experiment=…
```

**8. Sample app and demo triad.** `examples/helpcenter-app/` is a small Node RAG app over
the fictional help-center knowledge base already used in the demo seed:
- it retrieves passages by keyword, answers with Flash at temperature 0, and prints JSON
  with a `retrieval` span;
- `evals/support.jsonl` holds 40 cases with reference answers. I draft them; **you read and
  correct every one**, because a wrong reference poisons every later measurement.
- `PROMPT_VARIANT` selects one of three variants:
  - `v1`: the baseline;
  - `v1-reworded`: same instructions, different wording; must pass;
  - `v2-degraded`: drops the instruction to state the refund window and cite passages; must
    fail, naming the affected cases.

### Checks

- **Unit:**
  - canonical dataset hash (order-independent, whitespace-exact);
  - idempotency key;
  - the stdout parser (text, JSON, invalid JSON giving a clear error);
  - threshold verdicts on fixtures (min rate, drop with and without a baseline, skipped and
    errored handling);
  - the config schema.
- **Integration (bench branch):**
  - importing a version twice gives one version;
  - creating an experiment twice gives the same id;
  - budget reservation is all-or-nothing under concurrent creates;
  - a tagged trace for another project's experiment gives 404;
  - a duplicate case post gives the same trace;
  - only the gate's evaluators are queued;
  - seal with missing cases gives 409;
  - **20 concurrent settles of the last runs lead to exactly one `scoring` claim and one
    score job**;
  - the sweeper fails an overdue experiment;
  - experiment traces are absent from dashboard metrics.
- **Local end to end:** the CLI against the dev server and the bench worker, with the sample
  app:
  - `v1` on the default branch passes and becomes the baseline;
  - `v1-reworded` passes;
  - `v2-degraded` fails with the regressed cases listed;
  - a re-run returns the stored verdict with 0 new judge calls;
  - a deliberately crashing command, a tiny budget, and a too-short timeout give exit 1,
    2 and 2 respectively.
- **Live:**
  - migrate (with a backup and a row-count check), then deploy web and the drain job;
  - run the triad against the live site;
  - measure the time from seal until the drain job starts and until the verdict;
  - record judge calls and cost as measured.
- **Docs:** README section, `docs/TRACING_API.md` (experiment fields, the dataset and
  experiment endpoints), PHASES.md and RESUME_FACTS.md, with measured numbers only.

### Out of Phase 1, on purpose

- Repeats and statistics (Phase 2).
- The judge cache (Phase 3).
- The GitHub Action, the PR comment and the dashboard Experiments page (Phase 5).

The CLI already works in any CI, since GitHub Actions can run it as a plain step.

### Risks

- **Nondeterministic apps.** Apps that sample above temperature 0 make the threshold gate
  noisy. Phase 1 reports the numbers as they are. Phase 2's repeats and paired test are the
  fix, and the README says so.
- **The drain job's limits.** The job runs at most 8 minutes (`WORKER_MAX_SECONDS=480`). A
  large experiment may need two runs; the trigger restarts it if experiments are still open
  when it exits.
- **Judges can be wrong.** The gate compares judge scores. Calibration against human labels
  stays future work and is named as a limitation.
