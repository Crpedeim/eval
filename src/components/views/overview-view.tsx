import Link from "next/link";
import { Activity, ArrowRight, CircleDollarSign, Gauge, ShieldCheck, Send } from "lucide-react";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CostChart, LatencyChart, TokenChart, VolumeChart } from "@/components/charts";
import { EmptyState, KpiCard, PageHeader, RangeTabs, StatusDot } from "@/components/app/primitives";
import { delta, fmtAgo, fmtCompact, fmtInt, fmtMs, fmtPct, fmtScore, fmtUsd } from "@/lib/format";
import type { ProjectOverview } from "@/lib/project-data";

export type ViewContext = { basePath: string; readOnly: boolean };

export function OverviewView({ data, ctx }: { data: ProjectOverview; ctx: ViewContext }) {
  const { totals: t, previous: p, series } = data;
  const range = <RangeTabs days={data.days} hrefFor={(d) => `${ctx.basePath}?days=${d}`} />;
  const anchored = ctx.readOnly ? ` ending ${new Date(data.until).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : "";

  if (t.traces === 0 && p.traces === 0 && !ctx.readOnly) {
    return (
      <>
        <PageHeader title="Overview" description={`Last ${data.days} days`} actions={range} />
        <EmptyState
          icon={Send}
          title="No traces yet"
          action={<Button asChild><Link href={`${ctx.basePath}/keys`}>Create an API key <ArrowRight /></Link></Button>}
        >
          Send your first trace to <code className="font-mono">POST /api/v1/traces</code> with a project API key; it
          shows up here with its cost, latency and evaluation results.
        </EmptyState>
      </>
    );
  }

  const passed = data.evals.reduce((a, e) => a + e.passed, 0);
  const settled = data.evals.reduce((a, e) => a + e.passed + e.failed, 0);
  const firstTry = data.retries.totalRuns ? data.retries.firstTry / data.retries.totalRuns : null;

  return (
    <>
      <PageHeader title="Overview" description={`Last ${data.days} days${anchored}`} actions={range} />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard label="Traces" icon={Activity} value={fmtCompact(t.traces)} change={delta(t.traces, p.traces)} goodWhen="neutral"
                 sub={`${fmtCompact(t.tokens)} tokens`} spark={series.map((s) => s.traces)} tone="text-chart-1" />
        <KpiCard label="Spend" icon={CircleDollarSign} value={fmtUsd(t.costUsd)} change={delta(t.costUsd, p.costUsd)} goodWhen="down"
                 sub="computed from tokens × price table" spark={series.map((s) => s.costUsd)} tone="text-chart-2" />
        <KpiCard label="Latency p95" icon={Gauge} value={fmtMs(t.p95)} change={delta(t.p95, p.p95)} goodWhen="down"
                 sub={`p50 ${fmtMs(t.p50)}`} spark={data.latencyByDay.map((d) => d.p95 ?? 0)} tone="text-chart-5" />
        <KpiCard label="Eval pass rate" icon={ShieldCheck} value={fmtPct(t.passRate)}
                 change={t.passRate != null && p.passRate != null ? t.passRate - p.passRate : null} goodWhen="up"
                 sub={`${fmtInt(passed)} of ${fmtInt(settled)} evaluations passed`} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Trace volume</CardTitle>
            <CardDescription>Traces ingested per day</CardDescription>
          </CardHeader>
          <CardContent><VolumeChart data={series} /></CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Evaluator health</CardTitle>
            <CardDescription>Pass rate in this period</CardDescription>
            <CardAction>
              <Button asChild variant="ghost" size="sm"><Link href={`${ctx.basePath}/evaluations`}>All <ArrowRight /></Link></Button>
            </CardAction>
          </CardHeader>
          <CardContent className="space-y-4">
            {data.evals.length === 0 && <p className="text-sm text-muted-foreground">No evaluations in this period.</p>}
            {data.evals.map((e) => (
              <div key={e.evaluator}>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="truncate font-medium">{e.evaluator}</span>
                  <span className="tabular-nums text-muted-foreground">{fmtPct(e.passRate, 0)}</span>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-success" style={{ width: `${(e.passRate ?? 0) * 100}%` }} />
                </div>
                <div className="mt-1 flex gap-3 text-xs text-muted-foreground">
                  <span>{fmtInt(e.total)} runs</span>
                  {e.failed > 0 && <span>{fmtInt(e.failed)} failed</span>}
                  {e.errored > 0 && <span className="text-warning">{fmtInt(e.errored)} errored</span>}
                  {e.type === "llm_judge" && <span>avg {fmtScore(e.avgScore)}</span>}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Spend</CardTitle><CardDescription>USD per day</CardDescription></CardHeader>
          <CardContent><CostChart data={series} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Latency</CardTitle><CardDescription>p50 and p95 per day</CardDescription></CardHeader>
          <CardContent><LatencyChart data={data.latencyByDay} /></CardContent>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Tokens</CardTitle><CardDescription>Prompt and completion tokens per day</CardDescription></CardHeader>
          <CardContent><TokenChart data={series} /></CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Recent failures</CardTitle>
            <CardDescription>
              Worker health: {fmtPct(firstTry, 0)} first-try · {fmtInt(data.retries.retried)} retried · {fmtInt(data.retries.deadLettered)} dead-lettered
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data.failures.length === 0 ? (
              <p className="text-sm text-muted-foreground">No failed evaluations in this period.</p>
            ) : (
              <ul className="-mx-2 space-y-1">
                {data.failures.map((f, i) => (
                  <li key={i}>
                    <Link href={`${ctx.basePath}/traces/${f.traceId}`} className="flex items-start gap-2.5 rounded-md p-2 hover:bg-muted">
                      <StatusDot state={f.status === "failed" ? "error" : "fail"} className="mt-1.5" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-sm">
                          <span className="truncate font-medium">{f.evaluator}</span>
                          <Badge variant={f.status === "failed" ? "warning" : "destructive"}>
                            {f.status === "failed" ? "error" : fmtScore(f.score)}
                          </Badge>
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">{f.traceName} · {fmtAgo(f.at)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
