# CI gate: benchmark every push of your LLM app

On each push, CI runs **your real app** over a fixed dataset. Every answer is sent as a
trace and judged by evaluators from your project. The run then passes or fails against
thresholds you set:
- a minimum pass rate per evaluator;
- a maximum drop compared with the last passing run on your default branch.

The CLI's exit code gates the merge.

The roadmap and the reasoning are in [CI_GATE_PLAN.md](CI_GATE_PLAN.md). This page is the
contract.

## Setup

Three things go in your repository:

```
evalgate.json          which dataset, which command, which evaluators, which thresholds
evals/cases.jsonl      one case per line
your app's command     anything that reads a question on stdin and prints the answer
```

**`evalgate.json`**

```json
{
  "dataset": { "name": "support-qa", "path": "evals/cases.jsonl" },
  "command": "node answer.mjs",
  "traceName": "support.answer",
  "concurrency": 4,
  "caseTimeoutSeconds": 90,
  "timeoutSeconds": 900,
  "evaluators": [
    { "name": "rag-groundedness", "minPassRate": 0.85, "maxDrop": 0.05 },
    { "name": "correctness",      "minPassRate": 0.8,  "maxDrop": 0.05 },
    { "name": "output-not-empty", "minPassRate": 1 }
  ]
}
```

- `evaluators` are referenced by name. Create them in the dashboard (Evaluations → New
  evaluator) or use the four RAG evaluators every project starts with. Each needs
  `minPassRate`, `maxDrop` or both, each between 0 and 1.
- A gate run queues **only** these evaluators on its traces, whatever their trace-name scope
  or paused state. Your project's other evaluators don't run on gate traces.

**Cases (JSONL):** `{"key": "refund-window", "input": "Can I get a refund?", "expected": "…", "metadata": {…}}`
- `key` is required: letters, digits, `.`, `_` and `-`, at most 80. It must stay the same
  across edits, because it pairs a case with its result on the baseline.
- `expected` is optional. It is attached to the trace as `metadata.reference`, which the
  `correctness` template judges against.
- At most 200 cases, each input at most 20,000 characters.

**Your command** runs once per case, in the config file's directory:
- **stdin:** the case `input`.
- **Environment:** `EVALGATE_CASE_KEY`, `EVALGATE_CASE_JSON` (the whole case) and
  `EVALGATE_EXPERIMENT_ID`. `EVALGATE_API_KEY` is blanked for your command.
- **stdout:** either the answer as plain text, or one JSON object with any of the
  [trace fields](TRACING_API.md): `output` (required), `model`, `promptTokens`,
  `completionTokens`, `latencyMs`, `metadata`, `spans`. A RAG app should include a
  `retrieval` span with `metadata.documents`, so the groundedness, context-relevance and
  citation evaluators can see the passages.
- **Failures:** a non-zero exit, a timeout, or JSON without a string `output` is sent as a
  trace with `status: "error"`. That case counts as **failed for every evaluator**.

## Running it

```bash
EVALGATE_API_KEY=${{ secrets.EVALGATE_API_KEY }} npx tsx cli/evalgate.ts run \
  --url https://eval-web-827630707333.us-central1.run.app \
  --sha "$GITHUB_SHA" --ref "$GITHUB_REF_NAME" --default-branch main
```

| Exit | Meaning |
|---|---|
| 0 | pass |
| 1 | quality regression: an evaluator is below its minimum or dropped more than allowed |
| 2 | the gate could not run: bad config, rejected key, CI judge budget exhausted, a timeout, the app's traces were refused, an evaluation that failed to run |

Only runs on the default branch (`--ref` equal to `--default-branch`) that **pass** become
baselines. That way one bad merge can't lower the bar for everything after it.

A re-run of the same commit with the same dataset, gate and evaluator configs returns the
existing run, at no cost:
- if that run is complete, its verdict is printed again;
- if a previous CI attempt died midway, the CLI sends only the missing cases;
- `--force` starts a new run.

## How the verdict is computed

For each gate evaluator:
- **pass rate** = cases passed / cases with a verdict. App errors count as fails.
- **Skipped** runs are reported but not counted, for example a RAG judge on a case whose
  trace has no passages.
- **Fail** if the pass rate is below `minPassRate`.
- **Fail** if there is a comparable baseline and `pass rate − baseline pass rate < −maxDrop`.
- **Comparable** means the same dataset version, and the evaluator's config hash is
  unchanged. The hash covers type, config and the concrete judge model. A changed rubric
  measures the rubric, not your change, so it is never compared.
- **Error:** any evaluation that failed to run (infrastructure) makes the evaluator an error.

The run's verdict:
- **fail** if any evaluator failed;
- otherwise **inconclusive** (exit 2) if any evaluator errored or had no verdicts;
- otherwise **pass**.

The output pairs cases by `key` with the baseline and lists every case that went from pass to
fail (and back), with links to both traces.

Phase 2 replaces the max-drop rule with a paired statistical test (exact McNemar on discordant
cases, paired bootstrap, Holm correction), because a fixed drop threshold either fires on
judge noise or misses small regressions.

## Cost and limits

- **Judge budget.** Gate runs have their own daily judge budget per project:
  `CI_JUDGE_DAILY_LIMIT`, default 600 judge calls per UTC day. It is separate from the
  200/day for production traces.
- **Reserved up front.** A run reserves `cases × judge evaluators` calls when it starts. If
  they don't fit, it is refused (`429`, exit 2) before your app runs, never half-judged.
  Assertions are free and not counted. Retries of a failed judge call are not counted again.
- **Limits:** at most 2 gate runs in progress per project, and 8 evaluators per gate.
- **Keeping runs separate.** Gate traces are kept out of the dashboards' production metrics
  (overview, evaluator pass rates, trace list). `/projects/:id/traces?experiment=<id>`
  shows one run's traces.
- **Timeouts.** A run not finished `timeoutSeconds + 5 min` after it started is marked failed
  with how far it got, so a lost job can't hang CI.

## API (what the CLI calls)

All endpoints take `Authorization: Bearer <project API key>`. Another project's experiment is
a `404`.

| Endpoint | Does |
|---|---|
| `POST /api/v1/datasets/versions` `{name, cases}` | Registers an immutable, content-addressed version. The same cases in any order give the same version (`200`); a new version is `201`. |
| `POST /api/v1/experiments` `{datasetVersionId, gate: {evaluators}, gitSha?, gitRef?, onDefaultBranch?, timeoutSeconds?, force?}` | Starts a run (`201`) or returns the identical one (`200`, `reused: true`). Errors: `422` unknown evaluator (the response lists the project's evaluators), `429` CI budget (`needed`, `remaining`), `409` too many runs in progress. |
| `POST /api/v1/traces` with `experiment: {id, caseKey}` | One case's answer (see [TRACING_API.md](TRACING_API.md)). A repeated case returns the first trace (`200`, `duplicate: true`). Errors: `409` once the run is sealed, `422` for a key not in the dataset version. |
| `POST /api/v1/experiments/:id/seal` | Every case is answered: judging and scoring proceed. `409` lists missing case keys. On Cloud Run this also starts the worker immediately, rather than at the next 15-minute drain. |
| `GET /api/v1/experiments/:id` | Status (`running`, `sealed`, `scoring`, `complete`, `failed`), progress, verdict, and the full stats once complete. |

### Completion is claimed exactly once

1. After each evaluation of a gate trace settles, the worker counts settled evaluations with
   a query, not a counter.
2. When the count reaches `cases × evaluators`, the worker moves the run from `sealed` to
   `scoring` with a conditional update, and queues the score job in the same transaction.
3. If several workers settle the last evaluations at the same moment, only one wins that
   update. The integration test checks this with 20 concurrent claims.
