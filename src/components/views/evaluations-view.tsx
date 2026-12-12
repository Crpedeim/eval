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

export function EvaluationsView({ data, ctx }: { data: EvaluationsOverview; ctx: ViewContext }) {
  const range = <RangeTabs days={data.days} hrefFor={(d) => `${ctx.basePath}/evaluations?days=${d}`} />;
  return (
    <>
      <PageHeader
        title="Evaluations"
        description="Every trace is graded in the background by the project's evaluators: deterministic assertions and LLM judges."
        actions={range}
      />

      {data.evaluators.length === 0 ? (
        <EmptyState icon={ShieldCheck} title="No evaluators on this project">
          Evaluators are added per project; each runs on every new trace, or only on traces with a given name.
        </EmptyState>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {data.evaluators.map((e) => {
            const s = e.stats;
            return (
              <Card key={e.id} className="gap-4">
                <CardHeader>
                  <div className="flex items-start gap-3">
                    <Ring value={s?.passRate ?? null} />
                    <div className="min-w-0">
                      <CardTitle className="truncate">{e.name}</CardTitle>
                      <CardDescription className="mt-1 flex flex-wrap gap-1.5">
                        <Badge variant="outline">{e.type === "llm_judge" ? "LLM judge" : `assertion · ${e.rule ?? "rule"}`}</Badge>
                        {e.traceName && <Badge variant="secondary" className="font-mono">{e.traceName}</Badge>}
                        {!e.active && <Badge variant="warning">paused</Badge>}
                      </CardDescription>
                    </div>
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
                  {e.trend.length > 1 ? <PassTrendChart data={e.trend} /> : (
                    <p className="text-xs text-muted-foreground">Not enough runs in this period for a trend.</p>
                  )}
                  {(e.rubric || e.threshold != null) && (
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer font-medium text-foreground">
                        {e.type === "llm_judge" ? `Rubric · passes at score ≥ ${e.threshold}` : "Rule"}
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
