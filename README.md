# Eval Platform — LLM Evaluation & Observability

A multi-tenant platform for logging LLM calls and evaluating them automatically. Teams send
traces to an ingestion API; a background worker runs configurable evaluators against each
trace — deterministic assertions and LLM-as-judge — and the dashboard surfaces cost, latency
percentiles, and quality trends per project.

**Live:** https://eval-web-827630707333.us-central1.run.app (Google Cloud Run, us-central1;
Neon Postgres)

- **[Live demo](https://eval-web-827630707333.us-central1.run.app/demo)**: a public,
  read-only project. No account needed.
- **One-click sign-in** with GitHub, then create a project and an API key, and send traces
  as described in [docs/TRACING_API.md](docs/TRACING_API.md).

![Project overview in the live demo](public/screenshots/ui-overview.png)

---

## What it does

A customer's application POSTs a trace (input, output, model, tokens, latency) to the
ingestion API using a project API key. In a single database transaction the platform stores
the trace, creates one `EvalRun` row per active evaluator, and enqueues a job for each — so a
trace can never exist without its evaluations, and jobs can never exist for a trace that
rolled back.

A separate worker process drains the queue. Each job claims its `EvalRun` with a conditional
update, runs the evaluator, and settles the row. Deterministic evaluators (non-empty, max
length, regex, JSON-valid) run locally; `llm_judge` evaluators call a language model with a
rubric and parse a structured score and reasoning. Transient failures retry with jittered
exponential backoff; permanent failures settle immediately; jobs that exhaust their retries
are dead-lettered and marked failed.

The dashboard aggregates all of it — trace volume, spend, token usage, p50/p95/p99 latency,
per-evaluator pass rates, and retry health — scoped to the organizations the signed-in user
belongs to.

---

## Architecture

```mermaid
flowchart LR
    Client[Customer app] -->|POST /api/v1/traces<br/>API key| Web[eval-web<br/>Cloud Run service, min 0]
    User[User] -->|GitHub OAuth| Web
    Web -->|one transaction:<br/>Trace + Spans + EvalRuns + jobs| DB[(Neon Postgres<br/>+ pgvector + pg-boss)]
    DB -.->|pgboss.job| Worker[worker<br/>Cloud Run job eval-drain, every 15 min<br/>or worker pool eval-worker]
    Worker -->|claim / settle| DB
    Worker -->|llm_judge, RAG generate, embed| LLM[Gemini API]
    Worker -.->|retries exhausted| DLQ[Dead-letter queue]
    DLQ --> Worker
    Web -->|aggregations, RAG retrieval| DB
    Job[eval-migrate<br/>Cloud Run job] -->|prisma migrate deploy| DB
```

**Two processes, one image, different entry points.** The web service answers HTTP requests
and must return quickly. The worker is a long-lived process that polls the queue and has no
HTTP surface at all. On Google Cloud Run the web app is a request-scaled service (scales to
zero). The worker can run as a **worker pool**, Cloud Run's resource for always-on background
work without an endpoint, or, as it does now to keep the bill near zero, as a Cloud Run
**job** in drain mode that Cloud Scheduler starts every 15 minutes: it processes whatever is
queued and exits. Evaluations then settle within minutes instead of seconds. Migrations run
as a Cloud Run job; secrets live in Secret Manager. Details, costs and the cutover procedure:
[deploy/CLOUD_RUN.md](deploy/CLOUD_RUN.md).
(Until 2026-11-17 it ran on Railway as two services; that deployment is offline.)

The queue lives in the same Postgres as the application data (pg-boss), which is what makes
transactional enqueue possible at all.

### Data model

```
User → Membership → Organization → Project → { ApiKey, Trace, Evaluator }
                                                 Trace × Evaluator → EvalRun
```

Every row traces back to exactly one organization. Isolation is a property of the schema
rather than something enforced query by query.

### Stack

TypeScript · Next.js 16 (App Router) · React 19 · Tailwind CSS 4 · shadcn/ui (Radix) · lucide ·
Recharts · Postgres + pgvector · Prisma 7 · pg-boss · Auth.js · Gemini · Google Cloud Run
(service + job + Cloud Scheduler), Secret Manager, Neon

### Front end

- **App shell**: a collapsible sidebar (a sheet on phones), a project switcher, a user menu
  with sign-out, and dark and light themes (`next-themes`, follows the OS, with a toggle). It
  is built on shadcn/ui components and theme tokens defined once in `globals.css`.
- **Server-first rendering**: pages are React Server Components that load a typed read model
  (`src/lib/project-data.ts`) and render shared views (`src/components/views/*`). Filters,
  ranges and pagination live in the URL. Client components are used only where they're
  needed: charts, dialogs, menus, copy buttons.
- **Dashboard**: KPI cards with the change vs the previous period and SVG sparklines;
  themed area, bar and line charts (shadcn's Recharts wrapper); evaluator health; recent
  failures.
- **Evaluation results, decluttered**: each trace row shows one compact summary of its
  evaluations (a dot per evaluator and "2/3", details in a tooltip). The trace page has
  tabs (input/output, span tree, evaluation cards with a score bar against the threshold and
  collapsible reasoning). RAG eval runs group their metrics, and their question rows expand
  on demand.
- **Public demo** at `/demo`: the same views, read-only, for one project set by
  `DEMO_PROJECT_ID`. Reads are cached for 5 minutes, and it never renders a form or calls a
  write action.
- **Evaluator builder**: a dialog with templates, a live test run on a real trace (score,
  reasoning, tokens, cost) before saving, then edit, pause and delete from each card's menu.
  Server actions return errors as values; toasts confirm.
- **One-click GitHub sign-in**: `/login` is a route handler that redirects straight to
  GitHub and back to the page you came from (same-origin paths only).
- Loading skeletons, error boundaries, empty states and onboarding; checked at 375 px
  wide with no horizontal scroll.

---

## Key engineering decisions

### 1. Transactional enqueue solves the dual-write problem

Writing the trace and enqueueing its jobs are two operations. A crash between them leaves a
trace with no evaluations, or jobs pointing at a trace that never committed — the classic
dual-write problem, and normally it requires an outbox table to solve.

Because pg-boss stores jobs as rows in the same Postgres, `fromPrisma(tx)` routes the job
inserts through the application's own transaction. Trace, `EvalRun` rows and queue jobs all
commit or roll back together.

*Verified:* a forced failure mid-transaction leaves zero rows in `Trace`, zero in `EvalRun`,
**and zero in `pgboss.job`**. The third is the interesting one — it would be impossible with
Redis-backed queueing.

*Tradeoff:* couples the queue to the primary database, capping throughput well below what a
dedicated broker would reach. At this scale, the correctness guarantee is worth more.

### 2. Idempotency as a state machine, not an exception catch

Queue delivery is at-least-once, so the same job will eventually arrive twice. The worker
claims an `EvalRun` with a conditional update that only matches `queued` or `running`:

```ts
const claimed = await db.evalRun.updateManyAndReturn({
  where: { traceId, evaluatorId, status: { in: ["queued", "running"] } },
  data: { status: "running", attempts: { increment: 1 } },
});
if (claimed.length === 0) return;   // already settled — redelivery is a no-op
```

`done` and `failed` are terminal, so a redelivered job matches zero rows and returns cleanly.
Not a duplicate write, not an error.

`running` is deliberately claimable: if the worker dies mid-job the row is stranded in
`running`, and excluding it would deadlock that evaluation forever.

A unique constraint on `(traceId, evaluatorId)` backs this at the database level — two
mechanisms guarding two different paths.

*Verified:* sending duplicate jobs for a settled `EvalRun` produces `skip (already settled)`
and leaves exactly one row, with `attempts` unchanged.

### 3. Classify errors before deciding to retry

A rate limit is worth retrying — the same request will likely succeed shortly. A malformed
evaluator config will fail identically forever, and retrying it wastes time, money, and
pollutes the metrics.

Errors are classified as transient (429, 5xx, network faults) or permanent (4xx, invalid
config, missing rows). The worker's control over retries is expressed entirely through
whether the handler throws:

- **Permanent** → settle as `failed` and `return`. No retry.
- **Transient** → leave the row in `running` and `throw`, so pg-boss retries with backoff.

Unknown errors **default to permanent**. The costs are asymmetric: wrongly retrying means a
storm against something already broken, while wrongly failing means one evaluation to re-run
by hand.

Backoff is exponential with equal jitter (`retryDelay: 2`, capped at 60s), so simultaneous
failures don't synchronize their retries.

### 4. `batchSize: 1` for failure isolation

pg-boss treats a batch as a single unit of work — if one job in a batch of five throws, all
five are marked failed and retried. Idempotency makes the reruns harmless, but the accounting
is wrong: four healthy evaluations counted as failures, consuming retry budget for another
job's error.

Throughput traded for correct failure attribution. Throughput comes back from
`localConcurrency` instead (`EVAL_CONCURRENCY`, default 4): several independent workers in one
process, each still taking one job at a time, so a failure still belongs to exactly one job.
A CI gate run of 40 cases with 4 evaluators is 160 evaluations; one at a time, that took
15.8 minutes on the bench branch.

### 5. Two API planes with different auth

- **Ingestion** (`/api/v1/*`) — machine-to-machine, bearer API key, derives `projectId` from
  the key.
- **Application** (pages, `/api/projects/*`) — session auth via GitHub OAuth, derives
  organization membership from the signed-in user.

Different callers, different credentials, one tenancy invariant.

API keys are stored as SHA-256 hashes with a short non-secret prefix for lookup. A fast hash
rather than bcrypt is correct here — the keys are 24 random bytes, so the high-entropy threat
model that makes slow hashing valuable for passwords doesn't apply.

### 6. A single tenant-scoped data access layer

In a shared-schema multi-tenant system, one forgotten `WHERE` clause is a data breach. Rather
than relying on remembering, every application-plane query goes through one `TenantScope`
class whose methods already carry the organization filter. `db` is never imported directly
into a page — so "is this leak-free?" is answerable by grep rather than by audit.

Organization IDs come from the session, never from a request parameter. Accepting an `orgId`
query param would make the server a confused deputy: it has legitimate access to everything,
so it must not take instructions about what to access from the caller.

Aggregation queries use raw SQL, which bypasses those guarantees — so they live on
`TenantScope` behind an `assertProject()` call. Parameterization stops injection; it does
nothing about tenancy. A perfectly parameterized query against the wrong project is still a
breach.

**Cross-tenant requests return 404, not 403.** A 403 confirms the resource exists, which is
itself a leak.

*Verified:* a signed-in member of one organization requesting another's project, traces, or
metrics gets 404 on every route.

### 7. Pluggable judge provider

`JudgeProvider` is a three-member interface returning parsed JSON. Each implementation owns
its own structured-output mechanism — the Gemini provider uses `responseSchema`; an Anthropic
provider would use tool use — and callers don't care which. Switching judges is one
environment variable.

The judge prompt puts **reasoning before score** in both the system prompt and the response
schema, following the G-Eval finding that models score better after reasoning than when
emitting a number cold. The rubric explicitly instructs the judge to ignore output length, a
direct mitigation for the verbosity bias documented in the MT-Bench paper.

### 8. Evaluator registry

Evaluators are `{ type, configSchema, run }` objects in a registry, with config validated by
zod at execution time. Adding a new evaluator type is one file plus one registry line — no
changes to the worker, the queue, or the schema. Invalid config raises a `PermanentError`, so
a bad rubric fails once rather than three times.

---

## Debugging story: a 15-second transaction

Worth recording because the first hypothesis was wrong.

**Symptom.** Transactions taking 15 seconds in development. Concurrent requests failing with
Prisma `P2028` — unable to start a transaction in the given time.

**First hypothesis: connection exhaustion.** Plausible — two processes, a hot-reloading dev
server leaking pools, a hosted database with a connection ceiling.

**Disproved by evidence.** `pg_stat_activity` showed 8 total connections against a much
higher limit. Not exhaustion.

**Actual cause.** Roughly 300ms round-trip latency between my location and the database
region, multiplied by ~20 sequential statements inside a single transaction (BEGIN, insert,
select, insert, several queue inserts, COMMIT). The latency had always been there; before
transactions were introduced each statement was independent and the cost was invisible. The
transaction made them serialize, and held a connection for the duration — so the next request
timed out waiting to acquire one.

**Fix.** Co-locate the services with the database on deployment.

| | Local (cross-continent) | Deployed (same region) |
|---|---|---|
| `POST /api/v1/traces` | ~15s | <100ms |

The lesson generalizes: chatty transactions over high-latency links are a trap, and the fix is
either fewer round trips or a closer database. The queue inserts are now one `boss.insert()`
per transaction. That change came from the same trap recurring: enqueueing a 150-question
RAG eval run one job at a time inside one transaction exceeded the 30 s transaction timeout
against Neon, and rolled back cleanly.

---

## Running locally

**Requirements:** Node 22+, a Postgres database, a Gemini API key.

```bash
git clone <repo>
cd eval-platform
npm install
cp .env.example .env     # fill in the values
npx prisma migrate deploy
npx prisma db seed       # prints an API key — copy it, it is shown once
```

Two processes, two terminals:

```bash
npm run dev      # web
npm run worker   # queue consumer
```

The worker is a **separate long-lived process**. Without it, traces are ingested and jobs are
queued but nothing evaluates them.

The public demo needs a project with data: `npx tsx scripts/seed-demo.ts setup` (prints the id
for `DEMO_PROJECT_ID`), then `backfill` (free), `live` and `rag` (both call Gemini; see the
script's header). Tests that need a database run only against `TEST_DATABASE_URL` /
`TEST_DIRECT_URL`, never `.env`'s database.

Post a trace:

```bash
curl -X POST http://localhost:3000/api/v1/traces \
  -H "Authorization: Bearer <key from seed>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "summarize",
    "input": "The Apollo program ran from 1961 to 1972...",
    "output": "The Apollo program (1961-1972) put twelve astronauts on the Moon...",
    "model": "claude-sonnet-4-6",
    "promptTokens": 1200,
    "completionTokens": 80,
    "latencyMs": 950
  }'
```

### Environment

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Pooled connection — application runtime |
| `DIRECT_URL` | Direct connection — migrations and pg-boss schema setup |
| `AUTH_SECRET` | Signs session JWTs (`npx auth secret`) |
| `AUTH_URL` | Public base URL — required in production |
| `AUTH_TRUST_HOST` | `true` behind a TLS-terminating proxy |
| `AUTH_GITHUB_ID` / `AUTH_GITHUB_SECRET` | GitHub OAuth app credentials |
| `GEMINI_API_KEY` | Judge provider key |
| `JUDGE_MODEL` | Judge model identifier |

The pooled/direct split matters: connection poolers don't support the prepared statements
Prisma's migration engine and pg-boss's schema setup rely on.

---

## API

### `POST /api/v1/traces`

Bearer API key. Validates, computes cost from tokens and a model price table, stores the
trace and its spans, and enqueues one evaluation job per matching evaluator, all in one
transaction. Spans can nest (`id` / `parentId`), so one multi-agent run is one trace with
per-agent and per-call model, tokens, latency, status and cost.

```json
{ "id": "cmwkpvxwg000401s6bgia722i", "evalsQueued": 2, "costUsd": 0.0108, "spans": 5 }
```

Returns **202 Accepted**, not 200: evaluations run asynchronously. Cost is computed
server-side from token counts; it is never accepted from the caller.

The full contract (every field, types, defaults, error bodies, curl examples) is
[docs/TRACING_API.md](docs/TRACING_API.md). A test parses the doc's examples with the real
schema, and the multi-agent example was run against the live deployment, which returned the
response above.

### `GET /api/projects/:projectId/metrics?days=14`

Session auth. Returns time-bucketed volume and cost (empty days included), per-evaluator pass
rates, latency percentiles, and retry health. Range clamped to 90 days.

---

## Evaluators

**`assertion`** — deterministic. `non_empty`, `json_valid`, `contains`, `regex`,
`max_length`, `citations_valid`. Free, instant, catches structural problems only.

**`llm_judge`** — a rubric plus a pass threshold. Returns a 0–1 score with reasoning.
Catches semantic quality; costs money, adds latency, and is nondeterministic. Each judge runs
on **Flash** (`gemini-3.8-flash`) or **Pro** (`gemini-3.1-pro-preview`), and is billed at that
model's price.

Running both is the point. An output can be non-empty, well-formed, under the length limit,
and completely unrelated to the input — only the judge catches that.

### Evaluating any RAG app

A RAG app sends the passages it retrieved inside its trace (`metadata.documents` on a span
with `kind: "retrieval"`; see [docs/TRACING_API.md](docs/TRACING_API.md#rag-apps)). Every
new project starts with four RAG evaluators. They are queued only for traces that carry
passages:

| Evaluator | Catches | How |
|---|---|---|
| groundedness | hallucination: claims the passages don't support | judge sees question, numbered passages, answer |
| context relevance | retrieval that found the wrong passages | one judge call returns a verdict per passage; score = share relevant |
| answer relevance | answers that dodge the question | judge |
| citations | `[n]` markers that point at nothing | free, deterministic |

The demo's sample help-center app shows each one catching a planted mistake. A hallucinated
answer ("phone support 24/7" when the passage says there is none) fails groundedness. An
off-topic retrieval scores 0 on context relevance. A `[3]` with two passages fails the
citation check.

### Custom judges from the dashboard

**Evaluations → New evaluator** creates an LLM judge, RAG judge or assertion:
- start from a template (helpfulness, correctness against `metadata.reference`, tone and
  safety, conciseness, the RAG set) or a blank rubric;
- set the pass threshold, Flash or Pro, and optionally a trace name to scope it to;
- **test it on a recent trace** before saving (score, reasoning, tokens, cost);
- optionally run it on up to 50 recent matching traces.

Evaluators can be edited (future runs only), paused (results kept) and deleted. Config is
validated server-side with each evaluator type's zod schema. Regex patterns with nested
quantifiers are rejected so a user pattern can't stall the worker. A project has at most 8
evaluators.

**Daily judge limit.** The site is public and every judge call is billed to the deployment,
so each project gets 200 judge calls per UTC day (`JUDGE_DAILY_LIMIT`; projects in
`JUDGE_LIMIT_EXEMPT_PROJECTS` are exempt). Before each call the worker reserves a slot with
one atomic upsert, which only increments while under the limit, so concurrent workers can't
overshoot (tested with 12 concurrent reservations against a limit of 5). Over the limit, a
run settles as **skipped** with the reason, without calling the model. Skipped runs are
shown separately and never count toward pass rates.

---

## CI gate: benchmark every push

When a change to an LLM app is pushed, CI runs **the real app** over a fixed dataset. Each
answer is sent as a trace and judged by evaluators the project picks. Each case is compared
with the same case on the last passing run of the default branch, with a paired statistical
test, so judge noise doesn't fail the build and a real drop does. Minimum pass rates per
evaluator still apply. Contract: [docs/CI_GATE.md](docs/CI_GATE.md); roadmap:
[docs/CI_GATE_PLAN.md](docs/CI_GATE_PLAN.md).

```bash
EVALGATE_API_KEY=… npx tsx cli/evalgate.ts run --url https://… --sha "$GITHUB_SHA" --ref "$GITHUB_REF_NAME" --default-branch main
# exit 0 pass · 1 quality regression · 2 could not run (budget, timeout, API, an evaluation that failed to run)
```

- **Any app, any language.** The CLI runs the project's own command once per case: input on
  stdin, answer on stdout, as plain text or JSON with trace fields. A RAG app prints its
  retrieval span, so groundedness and citations are judged against what it actually
  retrieved. A crash or timeout counts as a failed case.
- **Datasets are immutable and content-addressed.** The same cases give the same version, so
  a baseline measured on 40 cases is never compared with a candidate measured on 41.
- **Only comparable baselines.** A baseline must be a *passing* run on the default branch, with
  the same dataset version and the same evaluator config hash (type, config and concrete judge
  model). One bad merge can't lower the bar, and a changed rubric is never mistaken for a
  changed app.
- **Pipeline guarantees.**
  - Gate traces queue only the gate's evaluators, in the same transaction as the trace.
  - Completion is counted with a query and claimed once (`sealed → scoring` by conditional
    update, with the score job queued in that transaction). 20 concurrent claims gave
    exactly one.
  - A sweeper fails runs past their deadline, so CI never hangs on a lost job.
  - Re-running the same commit returns the stored verdict at no cost.
- **Cost.** Gate runs have their own judge budget (`CI_JUDGE_DAILY_LIMIT`, default 600 per
  project per day). A run reserves all its judge calls up front, all or nothing: of 3
  concurrent runs that didn't all fit, exactly one started. Gate traces stay out of the
  dashboards' production metrics.
- **No 15-minute wait.** Sealing a run starts the Cloud Run drain job immediately through the
  Jobs API (debounced to once per 30 s), and the drain worker stays up while a gate run is
  being judged.

**Measured on the live site** with the sample app in [examples/helpcenter-app](examples/helpcenter-app):
a help-center RAG app for a fictional note-taking product, 40 cases with reference answers,
gated on groundedness, correctness, citations and non-empty output.

| Version | What changed | Verdict | Exit | App + posting | Seal → verdict | Judge calls | Judges | App |
|---|---|---|---|---|---|---|---|---|
| v1 on `main` | baseline | pass | 0 | 34 s | 113 s | 80 | $0.0972 | $0.0235 |
| v1-reworded (PR) | same instructions, other words | pass | 0 | 34 s | 196 s | 80 | $0.0887 | $0.0201 |
| v2-degraded (PR) | retrieval cut from top 3 to top 1 | **fail**: correctness 1.00 → 0.85, citations 0.95 → 0.85 | 1 | 46 s | 204 s | 80 | $0.0929 | $0.0204 |
| v1-reworded again | nothing (CI re-run) | pass, stored verdict reused | 0 | — | — | 0 new | — | — |

The failing run named its 10 regressed case/evaluator pairs (e.g. `invoice-download`,
`plan-free-limits`, `delete-account-recover`), all questions whose article had ranked 2nd or
3rd. Groundedness stayed at 1.00: the degraded app said "not covered" rather than inventing
answers.

One honest non-result is kept in the sample app as `v1-no-guard`. Removing the "answer only
from the passages / say you don't know" instruction **did not** degrade Flash: on bench it
still declined all 5 unanswerable questions, and the gate passed it, correctly. What changes
behaviour is the thing worth gating.

### Validation (Phase 4)

[docs/VALIDATION.md](docs/VALIDATION.md) is generated from measured data by
`scripts/validation/simulate.ts`. With fixed seeds, re-running it reproduces every number.

- **The noise model:** I judged the sample app's 40 v1 answers and its 40 top-1 answers 8 times each, with
  the cache off: 1,280 judge calls, $1.53. The judge is nearly deterministic. One case of 40 had
  mixed verdicts (`apps-linux`, correctness 6/8); every other case got the same verdict all 8 times.
- **A/A, 20,000 simulated comparisons per size:** 0% false alarms for the Phase 1 threshold, an
  unpaired Fisher test, the paired gate and paired + cache, at 40, 80 and 160 cases. With
  noise this small no rule fires, so this data can't show the threshold's weakness.
- **Pairing, against the real degraded app** (all 40 answers swapped for top-1 retrieval's,
  correctness −13 points): paired **87.7%** detection vs unpaired **36.7%**.
- **The cache raises power.** With 6 of 40 answers made to fail correctness: paired + cache
  **100%** vs paired 84.4%. At 160 cases with a 5-point drop: 95.0% vs 65.2%. Without the
  cache, a noise flip in the other direction can hide a real regression.
- **The 40-case floor is real:** 4 regressions can never be significant at α = 0.05, so
  detection is 0% with the cache and 17.6% without it, the latter only when noise adds a fifth.
  The gate's reported MDE (0.16–0.17) agrees with where the harness crosses 80%: between a
  10-point (17.6%) and a 15-point (84.4%) drop.
- **Reality check:**
  - 28 real pass-vs-pass pairs had the spread the independent-noise model predicts (SD 0.50
    real, 0.48 simulated), and the gates made 0 false alarms on the 56 ordered real pairs;
  - 10 pairs of live runs of the unchanged app had 0 discordant verdicts, against 0.38
    predicted for the one pair judged fresh.
- **Not done:** a noisier dataset (TriageAI) was started but stopped when the judge's prepaid
  credits ran out, and non-inferiority wasn't simulated. Limits are listed in the report.

### Judge cache (Phase 3)

Gate runs reuse a verdict when the evaluator config, judge model, everything the judge was
shown, and the repeat index are identical. An unchanged answer can't flip on judge noise,
which raises the paired test's power. Reserved budget that a run didn't use is returned when
it is scored. Contract: [docs/CI_GATE.md](docs/CI_GATE.md#judge-cache).

Measured live (revision `eval-web-00010`, 40 cases, 2 judge evaluators = 80 judge calls
uncached):

| Run | Verdict | Judge calls | Cache hits | Judges | Reserved calls returned |
|---|---|---|---|---|---|
| v1 on `main` (fills the cache) | pass | 80 | 0 | $0.0896 | 0 |
| v1 again on a PR, **no seed** | pass | 54 | 26 (33%) | $0.0652 | 26 |
| v1 on `main`, temperature 0 **+ seed 7** | pass | 30 | 50 (63%) | $0.0407 | 50 |
| v1 again on a PR, seeded | pass | **0** | **80 (100%)** | **$0** | 80 |
| top-1 retrieval on a PR, seeded | **fail** (correctness 5 / 0, p = 0.031) | 64 | 16 (20%) | $0.0833 | 16 |

- **The cache was exact.** In the unseeded re-run, 13 answers were identical and 27 reworded. All
  26 possible hits on the identical answers were hits, and there were none on the reworded ones.
- **Temperature 0 isn't enough** for Gemini; a fixed seed made the sample app repeatable.
- **Cutting retrieval changes the passages** in almost every prompt, so the groundedness judge,
  which sees them, got few hits.
- **Totals reconcile:** the day's CI budget used was 228, equal to the calls actually made.
  The cache holds 228 entries with 172 hits.

### The paired gate (Phase 2)

A fixed "fail if the pass rate dropped more than 5 points" can't tell noise from a real drop: at
40 cases, 3 cases flipping by chance is already 7.5 points. (How often that happens depends on
the judge: on the sample app's near-deterministic judge it didn't happen at all. See the
validation below.) Phase 2 compares each case
with itself on the baseline:

- **Exact one-sided McNemar** on the discordant cases: `r` went pass → fail, `i` fail → pass,
  `p = P(X ≥ r)` for `X ~ Bin(r + i, ½)`. Unchanged cases cancel out, and with them case
  difficulty, the largest source of variance.
- **Paired bootstrap** over cases (seeded by the run id, so reproducible) for the size of the
  change.
- **Two modes, two different multiplicity rules.** `regression` (default) fails only on a
  drop that is significant after **Holm** across evaluators *and* at least `delta`: it
  bounds false alarms. `noninferiority` passes only if every evaluator's lower bound is
  above `−delta`: an intersection–union test, which needs no correction. It bounds missed
  regressions.
- **Tarone's restriction before Holm.** With `m` discordant cases the smallest possible p is
  `0.5^m`, so an evaluator that can't reach significance is left out of the family. Without
  it, the live top-1 retrieval regression below would have **passed**: Holm over 4
  evaluators turns correctness's p = 0.0156 into 0.0625, because an assertion that never
  changed sat in the family.
- **Repeats** (1, 3 or 5 per case, per-case majority), with repeat agreement and ICC.
- **Minimum detectable effect** in every report, so a pass on an underpowered dataset isn't
  read as "no regression".

**Rescoring every stored run, read-only** (`scripts/gate-rescore.ts`, no model calls), with
the paired gate at α = 0.05, δ = 0.05:

| Run (40 cases) | Phase 1 rule | Paired `regression` | `noninferiority` |
|---|---|---|---|
| bench: v1-reworded | pass | pass (correctness 1 regressed / 0 improved, p = 0.5) | **fail** (lower bound −0.075) |
| bench: no-guard prompt | pass | pass (0 / 0) | pass |
| bench: top-1 retrieval | fail | **fail** (correctness 7 / 0, p = 0.0078) | fail |
| bench: crashing app | fail | fail (40 / 0) | fail |
| live: v1-reworded | pass | pass (0 / 0) | pass |
| live: top-1 retrieval | fail | **fail** (correctness 6 / 0, p = 0.0156) | fail |

**Live runs with the paired gate** (revision `eval-web-00009`, against the Phase 1 `main`
baseline):

| Version | Verdict | Exit | Correctness r / i, p (Holm) | Run time | Judge calls | Judges | App |
|---|---|---|---|---|---|---|---|
| v1-reworded | pass | 0 | 1 / 0, — (can't be significant) | 233 s | 80 | $0.0944 | $0.0202 |
| v2-degraded (top-1 retrieval) | **fail** | 1 | 7 / 0, 0.0078 | 189 s | 80 | $0.0975 | $0.0328 |
| v1-reworded, 3 repeats | pass | 0 | 0 / 0 | 606 s | 240 | $0.2736 | $0.0636 |

Run time is from creating the run to the verdict. With 3 repeats, the repeats agreed on 98% of
cases for correctness and 100% for the other three evaluators.

What this says, as measured:
- **40 cases is a small gate.** The reported MDE is 0.16–0.17: only drops of about 16 points
  or more are caught 80% of the time. Citations fell 0.95 → 0.85 (4 / 0) in the degraded
  run, and 4 discordant cases can never be significant at 0.05. More cases is the fix,
  not a looser test.
- **Non-inferiority is strict at this size.** A single flipped case out of 40 failed it on
  bench. Use it when missing a regression is worse than a false alarm, with more cases.
- **The judge is consistent here.** With 3 repeats, all but 2% of cases agreed. Repeats mostly
  buy confidence about the judge, at 3× the cost; Phase 4 measures noise directly.

## RAG

Document ingestion into pgvector, cited question answering, per-step tracing and a labelled
evaluation harness, built on the same queue, worker and judge machinery. Design:
[docs/RAG.md](docs/RAG.md). Measured results and caveats: [RESUME_FACTS.md](RESUME_FACTS.md).

- `POST /api/v1/documents`: upload `.md`, `.txt`, `.csv` or `.pdf` (multipart `file`, max 5MB).
  It is chunked and embedded by the worker (`ingest-document` queue).
- `POST /api/v1/rag/query` `{ "question": "...", "k": 5 }`: answer with citations, recorded as a
  `rag.answer` trace with `retrieve` and `generate` spans.
- `/projects/:id/rag`: upload, ask, per-step latency / tokens/sec / cost, and **Run
  evaluation** (bundled dataset or uploaded JSON, k, vector or hybrid retrieval).

```bash
npx prisma migrate deploy                    # needs the pgvector extension (Neon has it)
npx tsx scripts/add-rag-evaluators.ts        # faithfulness + relevance judges, scoped to rag.answer
BASE_URL=http://localhost:3000 API_KEY=<key> npm run rag:ingest -- datasets/rag/corpus/*
npm run rag:eval -- <projectId> datasets/rag/questions.json 5
npm test
```

### Results on a public benchmark

150 questions from **HotpotQA** (dev set, distractor setting, CC BY-SA 4.0; multi-hop
questions whose 8 distractor paragraphs were chosen to look similar to the question), over
1,561 chunks, k = 5, `gemini-3.8-flash` as generator and judge, `gemini-embedding-001`:

| | Vector-only (default) | Hybrid (pgvector + Postgres FTS, RRF) |
|---|---|---|
| Recall@5 | **0.974** | 0.774 |
| MRR@5 | **0.972** | 0.784 |
| Faithfulness (LLM judge) | 0.997 | 1.000 |
| Answer relevance (LLM judge) | **0.913** | 0.647 |
| Answer contains the gold answer | 0.820 | 0.587 |
| Request latency p50 / p95 | 2,693 / 3,758 ms | 2,746 / 4,062 ms |
| Cost per answer / **incl. the 2 judge calls** | $0.000828 / **$0.004385** | $0.000892 / $0.004640 |

Hybrid search was built, measured and **not** made the default: full-text search ranks the
second-hop paragraph low and the look-alike distractors high, and rank fusion lets that pull
distractors into the top 5. Method, per-question reports and the diagnosis:
[PHASES.md](PHASES.md) (Phase 2) and `datasets/rag/results/`. On the earlier 34
self-written questions every metric was at or near 1.0 (recall@5 1.000, judges 1.00), which
is why a public, harder set was added.

| Variable | Purpose |
|---|---|
| `RAG_MODEL` | Generator model (defaults to `JUDGE_MODEL`) |
| `RAG_THINKING_LEVEL` / `RAG_THINKING_BUDGET` | Thinking for Gemini 3 (default `LOW`) / Gemini 2.x (default `0`) |
| `EMBEDDING_MODEL` | Default `gemini-embedding-001` (768-d, fixed by the schema) |
| `RAG_RETRIEVAL` | `vector` (default, chosen by the benchmark) or `hybrid` |

---

## Deploying to Google Cloud Run

One Docker image runs in three roles (`ROLE=web`, `ROLE=worker`, `ROLE=migrate`).
`deploy/deploy_cloud_run.sh` backs up the database, stores secrets in Secret Manager, builds
with Cloud Build, migrates with a Cloud Run job, and deploys `eval-web` (service, min 0) and
`eval-worker` (worker pool, 1 instance). It refuses to start the worker until the previous
host's worker is confirmed stopped, since two consumers must never share the queues.

```bash
set -a; . ./.env; set +a
PROJECT=<gcp-project-id> ./deploy/deploy_cloud_run.sh backup apis secrets image migrate web
PROJECT=<gcp-project-id> RAILWAY_WORKER_STOPPED=yes ./deploy/deploy_cloud_run.sh worker status
```

Full procedure, why a worker pool, monthly cost and what costs money while idle:
[deploy/CLOUD_RUN.md](deploy/CLOUD_RUN.md). An always-on worker pool costs about $30.75 per
30 days at list price (1 vCPU / 512 MiB); the scheduled drain job used now is ~185,000
vCPU-seconds a month, inside Cloud Run's job free tier (about $3.52 at full list price), and
keep-warm pings keep cold starts rare. Low-cost mode: CLOUD_RUN.md, "Low-cost mode".

### Measured on the live deployment (2026-11-17)

| | |
|---|---|
| `POST /api/v1/traces`, server-side (Cloud Run request log) | p50 258 ms, p95 595 ms |
| Trace stored → its evaluations settled (assertion + LLM judge) | p50 6.5 s, p95 12.2 s with the always-on worker; within ~15 min in the current low-cost mode |
| Web cold start, first request on a new instance | 1.94–3.71 s server-side, 2.51 s client TTFB (was 14.09 s / 14.85 s before switching to the Next.js standalone server) |
| Document upload → chunked and embedded | 3 files, 55 chunks, 7.8 s |
| RAG eval from the Run evaluation button, 34 questions | recall@5 1.000, judges 1.00, p50 2.2 s per answer, $0.0067 per evaluated answer, 488 s until every judge run settled |

How each number was measured: [PHASES.md](PHASES.md), Phase 5.

---

## Known limitations

- **Tenant isolation is application-layer.** Row-Level Security would move the filter into
  Postgres so a missed `WHERE` fails closed rather than open. Sketch:

  ```sql
  alter table "Trace" enable row level security;
  create policy trace_tenant_isolation on "Trace" using (
    "projectId" in (
      select p.id from "Project" p
      join "Membership" m on m."orgId" = p."orgId"
      where m."userId" = current_setting('app.current_user_id', true)
    )
  );
  ```

  Not implemented: it requires every read to run inside a transaction that sets the session
  variable, and care that the setting doesn't leak between connection-pool checkouts.
- **Roles exist but aren't enforced.** The schema has `owner`/`admin`/`member`; nothing checks
  them yet.
- **JWT sessions, so no instant revocation.** Chosen because Prisma cannot run in Next.js's
  edge runtime, which a database-backed session strategy would require.
- **No caching or materialized views** on aggregation queries. Fine at current volume; a
  daily rollup table is the obvious next step.
- **Dashboard screenshots use synthetic data** (~5,000 generated traces) alongside real
  judged traces. Synthetic rows are marked in the database.
- **Region distance.** Cloud Run runs in `us-central1` and Neon in AWS `us-east-1`; trace
  ingestion makes several sequential database round trips, so `POST /api/v1/traces` takes
  258 ms p50 server-side. `us-east4` is the nearby Cloud Run region.
- **One worker, one job at a time.** A burst of traces queues behind the judges: 30 traces
  sent back to back settled their evaluations in 89 s p50 (6.5 s p50 when spaced out).
- **Judge = generator model** (`gemini-3.8-flash`), so self-preference bias is possible; a
  negative control shows the judges do reject bad answers.
- **Benchmark scope.** The HotpotQA corpus is only the paragraphs attached to the sampled
  questions, not all of Wikipedia, so retrieval is still close to the ceiling; one run per
  configuration, no confidence intervals.
- **Evaluators** have no management UI (scripts; new projects get the two RAG judges).

---

## What I'd add next

1. **Judge calibration harness** — human labels on a sample, Cohen's kappa against the judge,
   agreement tracked over time. Answers the question an eval platform must answer: is the
   judge any good?
2. **Consistency evaluator** — run the same judge N times, report variance.
3. **Reconciler** — sweep evaluations stuck in non-terminal states with no live job, and
   re-enqueue. The safety net beneath the transaction.
4. **Published ingestion SDK** with batching and a `wrap()` helper that times and logs a call
   automatically.
5. **Row-Level Security**, now viable post-deployment where a per-query transaction costs
   microseconds.

---

## Screenshots

From the [live demo](https://eval-web-827630707333.us-central1.run.app/demo) (dark and light themes).

**Traces**: search, result and model filters; one evaluation summary per row
![Traces list](public/screenshots/ui-traces.png)

**A multi-agent trace**: span tree with per-span model, tokens, tokens/sec and cost
![Multi-agent trace](public/screenshots/ui-trace.png)

**A RAG evaluation run** (150 HotpotQA questions): grouped metrics; a retrieval miss expanded to the answer, evidence and judge reasoning
![RAG eval run](public/screenshots/ui-eval-run.png)

Regenerate with `npx tsx scripts/screenshots.ts` (Microsoft Edge via playwright-core).
