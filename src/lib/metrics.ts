import { db } from "./db";

/**
 * Every aggregation covers the window (until - days, until]. `until` defaults to now; the
 * public demo anchors it at the demo project's latest trace so its charts never age out.
 * Daily buckets are UTC days ending with the day that contains `until`.
 */

export type TimePoint = {
  bucket: string;
  traces: number;
  costUsd: number;
  promptTokens: number;
  completionTokens: number;
};

export type EvalSummary = {
  evaluator: string;
  type: string;
  total: number;
  passed: number;
  failed: number;
  errored: number;
  /** Settled without a verdict: not applicable to the trace, or the daily judge limit. */
  skipped: number;
  passRate: number | null;
  avgScore: number | null;
  /** Recorded judge-call cost (llm_judge only), and how many runs carry a recorded cost. */
  costUsd: number;
  costedRuns: number;
  avgLatencyMs: number | null;
};

export type LatencyStats = {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  maxMs: number | null;
};

export type RetryHealth = {
  totalRuns: number;
  firstTry: number;
  retried: number;
  deadLettered: number;
};

const now = () => new Date();

/** Daily trace volume + cost, with empty days filled in. */
export async function timeSeries(projectId: string, days = 14, until: Date = now()): Promise<TimePoint[]> {
  return db.$queryRaw<TimePoint[]>`
    with buckets as (
      select generate_series(
        date_trunc('day', ${until}::timestamptz) - make_interval(days => ${days - 1}),
        date_trunc('day', ${until}::timestamptz),
        interval '1 day'
      ) as bucket
    )
    select
      to_char(b.bucket, 'YYYY-MM-DD')                    as bucket,
      count(t.id)::int                                   as "traces",
      coalesce(sum(t."costUsd"), 0)::float8              as "costUsd",
      coalesce(sum(t."promptTokens"), 0)::int            as "promptTokens",
      coalesce(sum(t."completionTokens"), 0)::int        as "completionTokens"
    from buckets b
    left join "Trace" t
      on date_trunc('day', t."createdAt") = b.bucket
     and t."projectId" = ${projectId} and t."experimentId" is null
     and t."createdAt" <= ${until}
    group by b.bucket
    order by b.bucket asc
  `;
}

/** Per-evaluator pass rates, scores and judge cost. */
export async function evalSummary(projectId: string, days = 14, until: Date = now()): Promise<EvalSummary[]> {
  return db.$queryRaw<EvalSummary[]>`
    select
      e.name                                                          as "evaluator",
      e.type::text                                                    as "type",
      count(*)::int                                                   as "total",
      count(*) filter (where er.status = 'done' and er.passed)::int    as "passed",
      count(*) filter (where er.status = 'done' and not er.passed)::int as "failed",
      count(*) filter (where er.status = 'failed')::int                as "errored",
      count(*) filter (where er.status = 'skipped')::int               as "skipped",
      case when count(*) filter (where er.status = 'done') = 0 then null
           else (count(*) filter (where er.status = 'done' and er.passed)::float8
                 / count(*) filter (where er.status = 'done')) end     as "passRate",
      avg(er.score)::float8                                            as "avgScore",
      coalesce(sum(er."costUsd"), 0)::float8                           as "costUsd",
      count(er."costUsd")::int                                         as "costedRuns",
      avg(er."latencyMs")::float8                                      as "avgLatencyMs"
    from "EvalRun" er
    join "Evaluator" e on e.id = er."evaluatorId"
    join "Trace" t     on t.id = er."traceId"
    where t."projectId" = ${projectId} and t."experimentId" is null
      and er."createdAt" >  ${until}::timestamptz - make_interval(days => ${days})
      and er."createdAt" <= ${until}
    group by e.name, e.type
    order by e.name
  `;
}

/** Latency percentiles. */
export async function latencyStats(projectId: string, days = 14, until: Date = now()): Promise<LatencyStats> {
  const [row] = await db.$queryRaw<LatencyStats[]>`
    select
      percentile_cont(0.5)  within group (order by "latencyMs")::float8 as "p50",
      percentile_cont(0.95) within group (order by "latencyMs")::float8 as "p95",
      percentile_cont(0.99) within group (order by "latencyMs")::float8 as "p99",
      max("latencyMs")::int                                            as "maxMs"
    from "Trace"
    where "projectId" = ${projectId} and "experimentId" is null
      and "latencyMs" is not null
      and "createdAt" >  ${until}::timestamptz - make_interval(days => ${days})
      and "createdAt" <= ${until}
  `;
  return row ?? { p50: null, p95: null, p99: null, maxMs: null };
}

export type LatencyPoint = { bucket: string; p50: number | null; p95: number | null };

/** Daily p50 / p95 latency, empty days included (null). */
export async function latencyDaily(projectId: string, days = 14, until: Date = now()): Promise<LatencyPoint[]> {
  return db.$queryRaw<LatencyPoint[]>`
    with buckets as (
      select generate_series(
        date_trunc('day', ${until}::timestamptz) - make_interval(days => ${days - 1}),
        date_trunc('day', ${until}::timestamptz),
        interval '1 day'
      ) as bucket
    )
    select
      to_char(b.bucket, 'YYYY-MM-DD') as bucket,
      percentile_cont(0.5)  within group (order by t."latencyMs")::float8 as "p50",
      percentile_cont(0.95) within group (order by t."latencyMs")::float8 as "p95"
    from buckets b
    left join "Trace" t
      on date_trunc('day', t."createdAt") = b.bucket
     and t."projectId" = ${projectId} and t."experimentId" is null
     and t."latencyMs" is not null
     and t."createdAt" <= ${until}
    group by b.bucket
    order by b.bucket asc
  `;
}

/** How well the retry machinery is doing. */
export async function retryHealth(projectId: string, days = 14, until: Date = now()): Promise<RetryHealth> {
  const [row] = await db.$queryRaw<RetryHealth[]>`
    select
      count(*)::int                                          as "totalRuns",
      count(*) filter (where er.attempts = 1)::int            as "firstTry",
      count(*) filter (where er.attempts > 1)::int            as "retried",
      count(*) filter (where er.error like '%dead-lettered%')::int as "deadLettered"
    from "EvalRun" er
    join "Trace" t on t.id = er."traceId"
    where t."projectId" = ${projectId} and t."experimentId" is null
      and er."createdAt" >  ${until}::timestamptz - make_interval(days => ${days})
      and er."createdAt" <= ${until}
  `;
  return row ?? { totalRuns: 0, firstTry: 0, retried: 0, deadLettered: 0 };
}

export type EvalTrendPoint = { evaluator: string; bucket: string; passed: number; settled: number };

/** Daily passed / settled counts per evaluator (days with no runs are omitted). */
export async function evalTrend(projectId: string, days = 14, until: Date = now()): Promise<EvalTrendPoint[]> {
  return db.$queryRaw<EvalTrendPoint[]>`
    select
      e.name                                                        as "evaluator",
      to_char(date_trunc('day', er."createdAt"), 'YYYY-MM-DD')      as "bucket",
      count(*) filter (where er.status = 'done' and er.passed)::int  as "passed",
      count(*) filter (where er.status = 'done')::int                as "settled"
    from "EvalRun" er
    join "Evaluator" e on e.id = er."evaluatorId"
    join "Trace" t     on t.id = er."traceId"
    where t."projectId" = ${projectId} and t."experimentId" is null
      and er."createdAt" >  ${until}::timestamptz - make_interval(days => ${days})
      and er."createdAt" <= ${until}
    group by 1, 2
    order by 1, 2
  `;
}

export type EvalFailure = {
  traceId: string;
  traceName: string;
  evaluator: string;
  status: string;
  score: number | null;
  reasoning: string | null;
  error: string | null;
  at: Date;
};

/** Latest failed (score below threshold) or errored evaluator runs. */
export async function recentEvalFailures(projectId: string, limit = 8, until: Date = now()): Promise<EvalFailure[]> {
  return db.$queryRaw<EvalFailure[]>`
    select
      t.id            as "traceId",
      t.name          as "traceName",
      e.name          as "evaluator",
      er.status::text as "status",
      er.score        as "score",
      left(er.reasoning, 280) as "reasoning",
      left(er.error, 280)     as "error",
      er."updatedAt"  as "at"
    from "EvalRun" er
    join "Evaluator" e on e.id = er."evaluatorId"
    join "Trace" t     on t.id = er."traceId"
    where t."projectId" = ${projectId} and t."experimentId" is null
      and er."updatedAt" <= ${until}
      and ((er.status = 'done' and er.passed = false) or er.status = 'failed')
    order by er."updatedAt" desc
    limit ${limit}
  `;
}

export type ProjectSummary = {
  projectId: string;
  traces: number;
  costUsd: number;
  evalRuns: number;
  passRate: number | null;
  lastTraceAt: Date | null;
};

/** 7-day totals for many projects in two grouped queries (cards on /projects). */
export async function projectSummaries(projectIds: string[], days = 7): Promise<{
  totals: ProjectSummary[];
  daily: { projectId: string; bucket: string; traces: number }[];
}> {
  if (projectIds.length === 0) return { totals: [], daily: [] };
  const [totals, daily] = await Promise.all([
    db.$queryRaw<ProjectSummary[]>`
      select
        p.id as "projectId",
        (select count(*)::int from "Trace" t where t."projectId" = p.id and t."experimentId" is null and t."createdAt" > now() - make_interval(days => ${days})) as "traces",
        (select coalesce(sum(t."costUsd"), 0)::float8 from "Trace" t where t."projectId" = p.id and t."experimentId" is null and t."createdAt" > now() - make_interval(days => ${days})) as "costUsd",
        ev.settled as "evalRuns",
        case when ev.settled = 0 then null else ev.passed::float8 / ev.settled end as "passRate",
        (select max(t."createdAt") from "Trace" t where t."projectId" = p.id and t."experimentId" is null) as "lastTraceAt"
      from "Project" p
      cross join lateral (
        select count(*) filter (where er.status = 'done')::int as settled,
               count(*) filter (where er.status = 'done' and er.passed)::int as passed
        from "EvalRun" er join "Trace" t on t.id = er."traceId"
        where t."projectId" = p.id and t."experimentId" is null and er."createdAt" > now() - make_interval(days => ${days})
      ) ev
      where p.id = any(${projectIds}::text[])
    `,
    db.$queryRaw<{ projectId: string; bucket: string; traces: number }[]>`
      select t."projectId" as "projectId", to_char(date_trunc('day', t."createdAt"), 'YYYY-MM-DD') as "bucket", count(*)::int as "traces"
      from "Trace" t
      where t."projectId" = any(${projectIds}::text[]) and t."experimentId" is null
        and t."createdAt" > date_trunc('day', now()) - make_interval(days => 13)
      group by 1, 2
    `,
  ]);
  return { totals, daily };
}

/** Newest trace time in a project (null if empty). */
export async function latestTraceAt(projectId: string): Promise<Date | null> {
  const r = await db.trace.findFirst({ where: { projectId, experimentId: null }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return r?.createdAt ?? null;
}

export type RagSpanStats = {
  name: string;
  count: number;
  p50: number | null;
  p95: number | null;
  avgPromptTokens: number | null;
  avgCompletionTokens: number | null;
  medianTokensPerSec: number | null;
  avgCostUsd: number | null;
};

export type RagRequestStats = {
  requests: number;
  avgCostUsd: number | null;
  totalCostUsd: number | null;
  p50: number | null;
  p95: number | null;
};

/** Per-step latency, tokens, tokens/sec and cost across RAG traces. */
export async function ragSpanStats(projectId: string, days = 14, until: Date = now()): Promise<RagSpanStats[]> {
  return db.$queryRaw<RagSpanStats[]>`
    select
      s.name                                                                         as "name",
      count(*)::int                                                                  as "count",
      percentile_cont(0.5)  within group (order by s."latencyMs")::float8            as "p50",
      percentile_cont(0.95) within group (order by s."latencyMs")::float8            as "p95",
      avg(s."promptTokens")::float8                                                  as "avgPromptTokens",
      avg(s."completionTokens")::float8                                              as "avgCompletionTokens",
      percentile_cont(0.5) within group (
        order by s."completionTokens" * 1000.0 / nullif(s."latencyMs", 0)
      ) filter (where s."completionTokens" > 0)::float8                              as "medianTokensPerSec",
      avg(s."costUsd")::float8                                                       as "avgCostUsd"
    from "Span" s
    join "Trace" t on t.id = s."traceId"
    where t."projectId" = ${projectId} and t."experimentId" is null
      and t.name = 'rag.answer'
      and t."createdAt" >  ${until}::timestamptz - make_interval(days => ${days})
      and t."createdAt" <= ${until}
    group by s.name
    order by min(s."startedAt" - t."createdAt"), s.name
  `;
}

/** Per-request (whole trace) cost and latency for RAG answers. */
export async function ragRequestStats(projectId: string, days = 14, until: Date = now()): Promise<RagRequestStats> {
  const [row] = await db.$queryRaw<RagRequestStats[]>`
    select
      count(*)::int                                                          as "requests",
      avg(sp.cost)::float8                                                   as "avgCostUsd",
      sum(sp.cost)::float8                                                   as "totalCostUsd",
      percentile_cont(0.5)  within group (order by t."latencyMs")::float8    as "p50",
      percentile_cont(0.95) within group (order by t."latencyMs")::float8    as "p95"
    from "Trace" t
    join lateral (select sum("costUsd") as cost from "Span" where "traceId" = t.id) sp on true
    where t."projectId" = ${projectId} and t."experimentId" is null
      and t.name = 'rag.answer'
      and t."createdAt" >  ${until}::timestamptz - make_interval(days => ${days})
      and t."createdAt" <= ${until}
  `;
  return row ?? { requests: 0, avgCostUsd: null, totalCostUsd: null, p50: null, p95: null };
}
