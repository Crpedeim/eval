import Link from "next/link";
import { ArrowLeft, ChevronRight, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AutoRefresh } from "@/components/auto-refresh";
import { PageHeader, SegmentedLinks, StatusDot, evalState } from "@/components/app/primitives";
import { fmtDateTime, fmtInt, fmtMs, fmtPct, fmtScore, fmtUsd } from "@/lib/format";
import type { RagEvalRunReport } from "@/lib/project-data";
import type { ViewContext } from "./overview-view";

export type RunFilter = "all" | "judge-failed" | "missed";

function Group({ title, rows }: { title: string; rows: [string, string][] }) {
  return (
    <Card className="gap-3">
      <CardHeader><CardTitle className="text-sm text-muted-foreground">{title}</CardTitle></CardHeader>
      <CardContent>
        <dl className="space-y-1.5">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-3">
              <dt className="text-sm text-muted-foreground">{k}</dt>
              <dd className="text-sm font-semibold tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

export function EvalRunView({ r, ctx, filter }: { r: RagEvalRunReport; ctx: ViewContext; filter: RunFilter }) {
  const cfg = (r.run.config ?? {}) as { retrieval?: string; generator?: string; judge?: string; embedder?: string };
  const settling = r.items.pending > 0 || r.judges.some((j) => j.pending > 0);
  const judgeNames = r.judges.map((j) => j.evaluator);
  const failedJudge = (row: (typeof r.rows)[number]) =>
    Object.values(row.judges).some((j) => j.status === "failed" || (j.status === "done" && j.passed === false));
  const rows = r.rows.filter((row) =>
    filter === "judge-failed" ? failedJudge(row) : filter === "missed" ? (row.recallAtK ?? 0) < 1 : true);
  const base = `${ctx.basePath}/rag/evals/${r.run.id}`;

  return (
    <>
      {settling && <AutoRefresh />}
      <Button asChild variant="ghost" size="sm" className="-ml-2 mb-2"><Link href={`${ctx.basePath}/rag`}><ArrowLeft /> RAG</Link></Button>
      <PageHeader
        title={r.run.dataset}
        description={
          <span className="flex flex-wrap items-center gap-1.5">
            <span>{fmtDateTime(r.run.createdAt)}</span>·<span>{r.items.done}/{r.items.total} answered</span>·<span>k={r.run.k}</span>
            <Badge variant="outline">{cfg.retrieval ?? "vector"}</Badge>
            {cfg.generator && <Badge variant="outline" className="font-mono">{cfg.generator}</Badge>}
            {settling && <Badge variant="secondary">running · refreshing every 5 s</Badge>}
            {r.items.failed > 0 && <Badge variant="warning">{r.items.failed} failed</Badge>}
          </span>
        }
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Group title="Retrieval" rows={[
          [`Recall@${r.run.k}`, fmtScore(r.retrieval.recallAtK, 3)],
          ["MRR", fmtScore(r.retrieval.mrr, 3)],
          ["Hit rate", fmtPct(r.retrieval.hitRate, 0)],
        ]} />
        <Group title="Answer quality" rows={[
          ...r.judges.map((j) => [j.evaluator.replace(/^rag-/, ""), `${fmtScore(j.meanScore)} · ${fmtPct(j.passRate, 0)} pass`] as [string, string]),
          ["Citation precision", fmtScore(r.citations.citationPrecision)],
          ['"I don\'t know"', fmtInt(r.citations.idk)],
        ]} />
        <Group title="Performance" rows={[
          ["Answer p50 / p95", `${fmtMs(r.latency.request.p50Ms)} / ${fmtMs(r.latency.request.p95Ms)}`],
          ["Retrieve p50", fmtMs(r.latency.retrieve.p50Ms)],
          ["Generate p50", fmtMs(r.latency.generate.p50Ms)],
          ["Tokens/sec (median)", r.tokens.tokensPerSecMedian == null ? "—" : r.tokens.tokensPerSecMedian.toFixed(1)],
        ]} />
        <Group title="Cost" rows={[
          ["Per answer", fmtUsd(r.cost.meanPerRequestFromSpansUsd)],
          ["Judges per answer", fmtUsd(r.cost.meanJudgePerAnswerUsd)],
          ["Per evaluated answer", fmtUsd(r.cost.meanPerEvalAnswerUsd)],
          ["Whole run", fmtUsd(r.cost.totalWithJudgesUsd)],
        ]} />
      </div>

      <div className="mt-6 mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Questions <span className="text-sm font-normal text-muted-foreground">({rows.length} of {r.rows.length})</span></h2>
        <SegmentedLinks value={filter} items={[
          { value: "all", label: "All", href: base },
          { value: "judge-failed", label: "A judge failed", href: `${base}?show=judge-failed` },
          { value: "missed", label: "Retrieval missed", href: `${base}?show=missed` },
        ]} />
      </div>

      <Card className="gap-0 overflow-hidden py-0">
        <div className="hidden grid-cols-[72px_1fr_64px_88px_80px_20px] gap-3 border-b bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
          <span>ID</span><span>Question</span><span className="text-right">Recall</span><span>Judges</span><span className="text-right">Latency</span><span />
        </div>
        {rows.length === 0 && <p className="p-4 text-sm text-muted-foreground">No questions match this filter.</p>}
        {rows.map((row) => (
          <details key={row.id} className="group border-b last:border-0 open:bg-muted/20">
            <summary className="grid cursor-pointer list-none grid-cols-[1fr_auto] items-center gap-3 px-4 py-2.5 hover:bg-muted/40 md:grid-cols-[72px_1fr_64px_88px_80px_20px] [&::-webkit-details-marker]:hidden">
              <span className="hidden truncate font-mono text-xs text-muted-foreground md:block">{row.questionId}</span>
              <span className="truncate text-sm">{row.question}</span>
              <span className="hidden text-right text-sm tabular-nums md:block">{fmtScore(row.recallAtK)}</span>
              <span className="hidden gap-1 md:flex">
                {judgeNames.map((n) => {
                  const j = row.judges[n];
                  return <StatusDot key={n} state={j ? evalState(j) : "pending"} />;
                })}
              </span>
              <span className="hidden text-right text-sm tabular-nums text-muted-foreground md:block">{fmtMs(row.latencyMs)}</span>
              <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
            </summary>
            <div className="grid gap-4 px-4 pt-1 pb-4 lg:grid-cols-2">
              <div className="space-y-3">
                <div>
                  <div className="text-xs font-medium text-muted-foreground">Answer</div>
                  <p className="mt-1 text-sm whitespace-pre-line">{row.answer ?? row.error ?? "—"}</p>
                </div>
                <div>
                  <div className="text-xs font-medium text-muted-foreground">
                    Labelled evidence · recall {fmtScore(row.recallAtK)}{row.relevantRanks.length > 0 && ` · found at rank ${row.relevantRanks.join(", ")}`}
                  </div>
                  <ul className="mt-1 space-y-1">
                    {row.evidence.map((e, i) => <li key={i} className="rounded-md bg-muted/60 px-2 py-1 text-xs">{e}</li>)}
                  </ul>
                </div>
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-muted-foreground">Judges</div>
                {row.judgeNotes.length === 0 && <p className="text-sm text-muted-foreground">Not judged yet.</p>}
                {row.judgeNotes.map((n) => {
                  const j = row.judges[n.evaluator];
                  return (
                    <div key={n.evaluator} className="rounded-md border p-2.5">
                      <div className="flex items-center gap-2 text-sm font-medium">
                        <StatusDot state={j ? evalState(j) : "pending"} />{n.evaluator}
                        <span className="ml-auto tabular-nums text-muted-foreground">{fmtScore(j?.score)}</span>
                      </div>
                      {(n.reasoning || n.error) && <p className="mt-1 text-xs text-muted-foreground">{n.error ?? n.reasoning}</p>}
                    </div>
                  );
                })}
                {row.traceId && (
                  <Button asChild variant="link" size="sm" className="px-0">
                    <Link href={`${ctx.basePath}/traces/${row.traceId}`}>Open trace <ExternalLink /></Link>
                  </Button>
                )}
              </div>
            </div>
          </details>
        ))}
      </Card>
    </>
  );
}
