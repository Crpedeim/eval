# CI gate: benchmark every push of your LLM app

On each push, CI runs **your real app** over a fixed dataset. Every answer is sent as a
trace and judged by evaluators from your project. The run then passes or fails:
- against a minimum pass rate per evaluator, if you set one;
- against the last passing run on your default branch, **case by case**, with a paired
  statistical test, so judge noise doesn't fail your build and a real drop does.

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
  "mode": "regression",
  "alpha": 0.05,
  "delta": 0.05,
  "repeats": 1,
  "evaluators": [
    { "name": "rag-groundedness", "minPassRate": 0.85 },
    { "name": "correctness",      "minPassRate": 0.8 },
    { "name": "output-not-empty", "minPassRate": 1 }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `mode` | `regression` | `regression`: fail only on a significant **and** meaningful drop (bounds false alarms). `noninferiority`: pass only when shown not worse (bounds missed regressions). See below. |
| `alpha` | 0.05 | The error rate the mode bounds: false alarms in `regression`, missed regressions in `noninferiority`. 0.001–0.2. |
| `delta` | 0.05 | The smallest drop in pass rate that matters, in pass-rate units (0.05 = 5 points). An evaluator can override it with its own `delta`. |
| `repeats` | 1 | Answer each case 1, 3 or 5 times and use each case's majority. Costs that many times more. |

- `evaluators` are referenced by name. Create them in the dashboard (Evaluations → New
  evaluator) or use the four RAG evaluators every project starts with. Each may set
  `minPassRate` (an absolute floor, 0–1) and `delta`. Phase 1's `maxDrop` is still
  accepted, as that evaluator's `delta`.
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
- **Environment:** `EVALGATE_CASE_KEY`, `EVALGATE_CASE_JSON` (the whole case),
  `EVALGATE_REPEAT` (0-based, with `repeats` > 1) and `EVALGATE_EXPERIMENT_ID`. `EVALGATE_API_KEY` is blanked for your command.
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
| 1 | quality regression: an evaluator is below its minimum, regressed significantly (`regression`), or was not shown non-inferior (`noninferiority`) |
| 2 | the gate could not run: bad config, rejected key, CI judge budget exhausted, a timeout, the app's traces were refused, an evaluation that failed to run |

Only runs on the default branch (`--ref` equal to `--default-branch`) that **pass** become
baselines. That way one bad merge can't lower the bar for everything after it.

A re-run of the same commit with the same dataset, gate and evaluator configs returns the
existing run, at no cost:
- if that run is complete, its verdict is printed again;
- if a previous CI attempt died midway, the CLI sends only the missing cases;
- `--force` starts a new run.

## How the verdict is computed

**Per case.** For each gate evaluator, a case's result is its verdict, or with `repeats` > 1
the majority of its repeats. An app error counts as a fail. **Skipped** runs (for example a
RAG judge on a trace without passages) are reported but not counted. Any evaluation that
failed to run (infrastructure) makes the evaluator an **error**.

**Floor.** Fail if the pass rate is below `minPassRate`.

**Against the baseline**, the last passing run on the default branch with the same dataset
version. Only evaluators whose config hash is unchanged are compared: the hash covers type,
config and the concrete judge model, and a changed rubric measures the rubric, not your
change. Cases are paired by `key`:
- **regressions** `r`: cases that went pass → fail; **improvements** `i`: fail → pass. Cases
  that didn't change carry no information about the change and cancel out. That is what
  pairing buys: case difficulty, the largest source of variance, drops out.
- **p**: exact one-sided McNemar test, `P(X ≥ r)` for `X ~ Binomial(r + i, ½)`. Exact
  because the chi-square approximation is poor at the handful of discordant cases a
  40-case run has.
- **change** and **interval**: the mean per-case change in pass rate and a paired bootstrap
  over cases (4,000 resamples, seeded by the run id, so it is reproducible).

**`regression` mode** (default) fails an evaluator when **both** hold:
- `p`, Holm-adjusted across the gate's evaluators, is below `alpha`: confident the drop is
  real. Before Holm, an evaluator whose `r + i` discordant cases can't reach significance
  at all (`0.5^(r+i) ≥ alpha`, Tarone's restriction) is left out of the family, so an
  assertion that never changes doesn't cost the others power;
- the observed change is at most `−delta`: the drop is large enough to matter.

It bounds **false alarms** at `alpha`. A small dataset can miss a real regression; the
report's **MDE** says how small a drop it would catch.

**`noninferiority` mode** passes an evaluator only when the bootstrap's (1 − `alpha`) lower
bound of the change is above `−delta`, for every evaluator. Requiring all of them is an
intersection–union test, valid at `alpha` with no multiplicity correction. It bounds
**missed regressions**. A small dataset can fail when nothing changed: at 40 cases a single
flipped case puts the lower bound at −0.075. With no comparable baseline, a pull-request run
is **inconclusive** in this mode, and a default-branch run decides on its floors.

**MDE** (minimum detectable effect): the smallest pass-rate drop `regression` mode would
catch 80% of the time with this many cases, estimated by simulation. For now the noise level
comes from this run's improvements; Phase 4 measures it from repeated identical runs.

**Repeat agreement and ICC** (with `repeats` > 1): the share of cases whose repeats all
agreed, and the intraclass correlation of the votes. A high ICC means more cases would help
more than more repeats. When nearly every case passes, there is almost no between-case
variance and the ICC is near 0 or undefined; read the agreement instead.

The run's verdict:
- **fail** if any evaluator failed;
- otherwise **inconclusive** (exit 2) if any evaluator errored, had no verdicts, or (in
  `noninferiority`) had no baseline;
- otherwise **pass**.

The output lists every case that went pass → fail (and back) with links to both traces,
plus what Phase 1's fixed drop rule would have said when it disagrees.

## Judge cache

Gate runs reuse a judge verdict when nothing it depends on changed. The key is
`sha256(evaluator config hash, what the judge was shown, repeat index)`:
- the **config hash** covers type, rubric, threshold, mode and the concrete judge model, so an
  edited rubric or a new model never hits an old verdict;
- **what the judge was shown** is its system prompt and full prompt: input, reference answer,
  retrieved passages and the answer. Bookkeeping the judge doesn't see (case key, repeat
  number in metadata) doesn't affect it;
- the **repeat index** keeps each repeat's own verdict, so repeats of an identical answer still
  sample the judge independently the first time.

A hit costs nothing and is marked `cached` on the evaluation. Only gate traces use the cache;
production traces are always judged. Entries older than `JUDGE_CACHE_TTL_DAYS` (default 30)
are judged again, in case the model behind an id drifts. `JUDGE_CACHE=off` disables it.

Beyond cost, an answer that didn't change gets the baseline's verdict, so it can't flip on
judge noise. Discordant cases then come from answers that actually changed. That raises the
paired test's power; its false-alarm rate was already bounded, so it barely moves.

**Make your app's answers repeatable**, or the cache can't help. It only reuses verdicts on
byte-identical answers. Gemini at temperature 0 is *not* deterministic: two runs of the
unchanged sample app reworded 27 of 40 answers and hit the cache 26 times out of 80. With
`seed` fixed as well (`generationConfig: { temperature: 0, seed: 7 }`), the next unchanged
run hit 80 of 80.

When a run is scored, reserved judge calls it didn't use (cache hits, cases where the app
failed) go back to the day's CI budget. This happens in the same transaction that completes
the run, so it happens once. Runs that time out or fail are not refunded. The report shows
judge calls, cache hits and the hit rate.

## Cost and limits

- **Judge budget.** Gate runs have their own daily judge budget per project:
  `CI_JUDGE_DAILY_LIMIT`, default 600 judge calls per UTC day. It is separate from the
  200/day for production traces.
- **Reserved up front.** A run reserves `cases × repeats × judge evaluators` calls when it starts, and gets back the ones it didn't use when it is scored. If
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
| `POST /api/v1/traces` with `experiment: {id, caseKey, repeat?}` | One answer (see [TRACING_API.md](TRACING_API.md)); `repeat` is 0-based, default 0. The same answer twice returns the first trace (`200`, `duplicate: true`). Errors: `409` once the run is sealed, `422` for a key not in the dataset version or a repeat out of range. |
| `POST /api/v1/experiments/:id/seal` | Every case is answered: judging and scoring proceed. `409` lists missing case keys. On Cloud Run this also starts the worker immediately, rather than at the next 15-minute drain. |
| `GET /api/v1/experiments/:id` | Status (`running`, `sealed`, `scoring`, `complete`, `failed`), progress, verdict, and the full stats once complete. |

### Completion is claimed exactly once

1. After each evaluation of a gate trace settles, the worker counts settled evaluations with
   a query, not a counter.
2. When the count reaches `cases × evaluators`, the worker moves the run from `sealed` to
   `scoring` with a conditional update, and queues the score job in the same transaction.
3. If several workers settle the last evaluations at the same moment, only one wins that
   update. The integration test checks this with 20 concurrent claims.
