import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PassTrendChart } from "@/components/charts";
import { EmptyState, PageHeader, RangeTabs, StatusDot } from "@/components/app/primitives";
import { fmtAgo, fmtInt, fmtMs, fmtScore, fmtUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { EvaluationsOverview } from "@/lib/project-data";
import type { ViewContext } from "./overview-view";
import { Progress } from "@/components/ui/progress";
import { describeEvaluator } from "@/lib/evaluators/describe";
import { EvaluatorDialog, EvaluatorMenu, type ManageContext } from "@/components/app/evaluator-dialog";

/** Present on the signed-in page only; the demo renders the same view read-only. */
export type EvaluationsManage = ManageContext & { usage: { used: number; limit: number | null }; maxEvaluators: number };


function UsageStrip({ manage, count }: { manage: EvaluationsManage; count: number }) {
  const { used, limit } = manage.usage;
  return (
    <div className="mb-4 flex flex-col gap-2 rounded-xl border bg-card px-4 py-3 text-sm lg:flex-row lg:items-center lg:justify-between lg:gap-6">
      <div className="flex shrink-0 items-center gap-3">
        <span className="text-muted-foreground">Judge calls today</span>
        {limit == null ? (
          <span className="font-medium tabular-nums">{fmtInt(used)} · no limit</span>
        ) : (
          <>
            <Progress value={limit ? Math.min(100, (used / limit) * 100) : 100} className="h-1.5 w-32 sm:w-40" />
            <span className="font-medium tabular-nums">{fmtInt(used)} / {fmtInt(limit)}</span>
          </>
        )}
      </div>
      <span className="text-xs text-muted-foreground lg:text-right">
        Resets 00:00 UTC; over the limit, judge runs are skipped. Assertions are free. {count} / {manage.maxEvaluators} evaluators.
      </span>
    </div>
  );
}

/** Pass rate as a ring (SVG, server-rendered). */
function Ring({ value }: { value: number | null }) {
  const r = 22, c = 2 * Math.PI * r, v = value ?? 0;
  const tone = value == null ? "text-muted-foreground" : v >= 0.9 ? "text-success" : v >= 0.7 ? "text-warning" : "text-destructive";
  return (
    <div className="relative size-14 shrink-0">
      <svg viewBox="0 0 56 56" className="size-14 -rotate-90" aria-hidden>
        <circle cx="28" cy="28" r={r} className="fill-none stroke-muted" strokeWidth={5} />
        <circle cx="28" cy="28" r={r} className={cn("fill-none stroke-current", tone)} strokeWidth={5}
                strokeLinecap="round" strokeDasharray={`${c * v} ${c}`} />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold tabular-nums">
        {value == null ? "—" : `${Math.round(v * 100)}%`}
      </span>
    </div>
  );
}

export function EvaluationsView({ data, ctx, manage }: { data: EvaluationsOverview; ctx: ViewContext; manage?: EvaluationsManage }) {
  const range = <RangeTabs days={data.days} hrefFor={(d) => `${ctx.basePath}/evaluations?days=${d}`} />;
  const canAdd = manage && data.evaluators.length < manage.maxEvaluators;
  return (
    <>
      <PageHeader
        title="Evaluations"
        description="Every trace is graded in the background by the project's evaluators: deterministic assertions, LLM judges, and RAG judges that check answers against the retrieved passages."
        actions={<div className="flex flex-wrap items-center gap-2">{range}{canAdd && <EvaluatorDialog manage={manage} />}</div>}
      />
      {manage && <UsageStrip manage={manage} count={data.evaluators.length} />}

      {data.evaluators.length === 0 ? (
        <EmptyState icon={ShieldCheck} title="No evaluators on this project" action={canAdd ? <EvaluatorDialog manage={manage} /> : undefined}>
          Evaluators are added per project; each runs on every new trace, or only on traces with a given name.
        </EmptyState>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {data.evaluators.map((e) => {
            const s = e.stats;
            const d = describeEvaluator(e.type, e.config);
            return (
              <Card key={e.id} className="gap-4">
                <CardHeader>
                  <div className="flex items-start gap-3">
                    <Ring value={s?.passRate ?? null} />
                    <div className="min-w-0 flex-1">
                      <CardTitle className="truncate">{e.name}</CardTitle>
                      <CardDescription className="mt-1 flex flex-wrap gap-1.5">
                        <Badge variant="outline">{d.kind}</Badge>
                        {d.model && <Badge variant="outline">{d.model}</Badge>}
                        {e.traceName && <Badge variant="secondary" className="font-mono">{e.traceName}</Badge>}
                        {!e.active && <Badge variant="warning">paused</Badge>}
                      </CardDescription>
                    </div>
                    {manage && (
                      <EvaluatorMenu
                        manage={manage}
                        evaluator={{ id: e.id, name: e.name, type: e.type, active: e.active, traceName: e.traceName, config: e.config }}
                      />
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <dl className="grid grid-cols-3 gap-2 text-center">
                    {[
                      ["Runs", fmtInt(s?.total ?? 0)],
                      ["Failed", fmtInt(s?.failed ?? 0)],
                      ["Errored", fmtInt(s?.errored ?? 0)],
                      ["Avg score", fmtScore(s?.avgScore)],
                      // runs judged before usage was recorded have no cost: unknown, not $0
                      ["Judge cost", e.type === "llm_judge" && s?.costedRuns ? fmtUsd(s.costUsd) : "—"],
                      ["Avg judge time", e.type === "llm_judge" ? fmtMs(s?.avgLatencyMs) : "—"],
                    ].map(([k, v]) => (
                      <div key={k} className="rounded-md bg-muted/50 px-2 py-1.5">
                        <dt className="text-[11px] text-muted-foreground">{k}</dt>
                        <dd className="text-sm font-medium tabular-nums">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  {(s?.skipped ?? 0) > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {fmtInt(s!.skipped)} skipped (no retrieved passages, or the daily judge limit); not counted in the pass rate.
                    </p>
                  )}
                  {e.trend.length > 1 ? <PassTrendChart data={e.trend} /> : (
                    <p className="text-xs text-muted-foreground">Not enough runs in this period for a trend.</p>
                  )}
                  {(e.rubric || e.threshold != null) && (
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer font-medium text-foreground">
                        {e.type === "llm_judge" ? `${(e.config as { mode?: string }).mode === "context_relevance" ? "Criteria" : "Rubric"} · passes at score ≥ ${e.threshold}` : "Rule"}
                      </summary>
                      {e.rubric && <p className="mt-2 whitespace-pre-line">{e.rubric}</p>}
                    </details>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Card className="mt-6 gap-0 overflow-hidden py-0">
        <CardHeader className="border-b py-4">
          <CardTitle>Latest failures</CardTitle>
          <CardDescription>Evaluations that scored below their threshold, or could not run</CardDescription>
        </CardHeader>
        {data.failures.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">Nothing has failed.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableHead className="pl-4">Evaluator</TableHead><TableHead>Trace</TableHead>
                <TableHead className="text-right">Score</TableHead><TableHead className="hidden md:table-cell">Why</TableHead>
                <TableHead className="pr-4 text-right">When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.failures.map((f, i) => (
                <TableRow key={i} className="relative">
                  <TableCell className="pl-4">
                    <span className="flex items-center gap-2"><StatusDot state={f.status === "failed" ? "error" : "fail"} />{f.evaluator}</span>
                  </TableCell>
                  <TableCell>
                    <Link href={`${ctx.basePath}/traces/${f.traceId}`} className="after:absolute after:inset-0 hover:underline">{f.traceName}</Link>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{f.status === "failed" ? <Badge variant="warning">error</Badge> : fmtScore(f.score)}</TableCell>
                  <TableCell className="hidden max-w-md truncate text-xs text-muted-foreground md:table-cell">{f.error ?? f.reasoning}</TableCell>
                  <TableCell className="pr-4 text-right text-xs text-muted-foreground">{fmtAgo(f.at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
      <p className="mt-3 text-xs text-muted-foreground">Pass rates count settled runs; errored runs could not be judged and are counted separately.</p>
    </>
  );
}
