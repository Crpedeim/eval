import Link from "next/link";
import { ArrowRight, BookOpenText, CircleDollarSign, FileText, FlaskConical, Gauge, Layers, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState, KpiCard, PageHeader } from "@/components/app/primitives";
import { fmtAgo, fmtCompact, fmtInt, fmtMs, fmtScore, fmtUsd } from "@/lib/format";
import type { RagOverview } from "@/lib/project-data";
import type { ViewContext } from "./overview-view";

type Run = RagOverview["evalRuns"][number];

function Metric({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-md bg-muted/50 px-2.5 py-1.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={`text-sm font-semibold tabular-nums ${tone ?? ""}`}>{value}</div>
    </div>
  );
}

function RunCard({ r, basePath }: { r: Run; basePath: string }) {
  const cfg = (r.run.config ?? {}) as { retrieval?: string; generator?: string; via?: string };
  const pending = r.items.pending > 0 || r.judges.some((j) => j.pending > 0);
  return (
    <Link href={`${basePath}/rag/evals/${r.run.id}`} className="group">
      <Card className="h-full gap-4 transition-colors group-hover:border-primary/40">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FlaskConical className="size-4 text-primary" />
            <span className="truncate">{r.run.dataset}</span>
            <ArrowRight className="ml-auto size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
          </CardTitle>
          <CardDescription className="flex flex-wrap items-center gap-1.5">
            <span>{fmtAgo(r.run.createdAt)}</span>·<span>{r.items.total} questions</span>·<span>k={r.run.k}</span>
            <Badge variant="outline">{cfg.retrieval ?? "vector"}</Badge>
            {pending && <Badge variant="secondary">running · {r.items.pending} left</Badge>}
            {r.items.failed > 0 && <Badge variant="warning">{r.items.failed} failed</Badge>}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-3 gap-2">
          <Metric label={`Recall@${r.run.k}`} value={fmtScore(r.retrieval.recallAtK, 3)} />
          <Metric label="MRR" value={fmtScore(r.retrieval.mrr, 3)} />
          <Metric label="p95" value={fmtMs(r.latency.request.p95Ms)} />
          {/* the RAG judges first; unscoped evaluators (assertions) also run on rag.answer traces */}
          {[...r.judges].sort((x, y) => Number(!x.evaluator.startsWith("rag-")) - Number(!y.evaluator.startsWith("rag-"))).slice(0, 2).map((j) => (
            <Metric key={j.evaluator} label={j.evaluator.replace(/^rag-/, "")} value={fmtScore(j.meanScore)} />
          ))}
          <Metric label="$/answer incl. judges" value={fmtUsd(r.cost.meanPerEvalAnswerUsd ?? r.cost.meanPerRequestFromSpansUsd)} />
        </CardContent>
      </Card>
    </Link>
  );
}

const DOC_BADGE: Record<string, "success" | "destructive" | "secondary"> = { ready: "success", failed: "destructive" };

export function RagView({ data, ctx, actions }: { data: RagOverview; ctx: ViewContext; actions?: React.ReactNode }) {
  const chunks = data.docs.reduce((a, d) => a + d.chunkCount, 0);
  const gen = data.spans.find((s) => s.name === "generate");

  return (
    <>
      <PageHeader
        title="RAG"
        description="Documents chunked and embedded into pgvector, answered with citations, every answer traced and judged."
        actions={actions}
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard label="Knowledge base" icon={Layers} value={fmtInt(data.docs.length)} sub={`documents · ${fmtInt(chunks)} chunks`} />
        <KpiCard label="Answers" icon={BookOpenText} value={fmtCompact(data.requests.requests)} sub={`last ${data.days} days`} />
        <KpiCard label="Latency p95" icon={Gauge} value={fmtMs(data.requests.p95)} sub={`p50 ${fmtMs(data.requests.p50)} · retrieve + generate`} />
        <KpiCard label="Cost per answer" icon={CircleDollarSign} value={fmtUsd(data.requests.avgCostUsd)}
                 sub={gen?.medianTokensPerSec ? `${gen.medianTokensPerSec.toFixed(1)} tok/s median` : "retrieve + generate"} />
      </div>

      <Tabs defaultValue="runs" className="mt-6">
        <TabsList>
          <TabsTrigger value="runs">Eval runs ({data.evalRuns.length})</TabsTrigger>
          <TabsTrigger value="steps">Pipeline steps</TabsTrigger>
          <TabsTrigger value="docs">Documents ({data.docs.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="runs" className="mt-4">
          {data.evalRuns.length === 0 ? (
            <EmptyState icon={FlaskConical} title="No evaluation runs yet">
              A run answers a labelled question set through the live pipeline and scores retrieval (recall@k, MRR) and
              answers (faithfulness, relevance).
            </EmptyState>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {data.evalRuns.map((r) => <RunCard key={r.run.id} r={r} basePath={ctx.basePath} />)}
            </div>
          )}
        </TabsContent>

        <TabsContent value="steps" className="mt-4">
          <Card className="gap-0 overflow-hidden py-0">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableHead className="pl-4">Step</TableHead><TableHead className="text-right">Count</TableHead>
                  <TableHead className="text-right">p50</TableHead><TableHead className="text-right">p95</TableHead>
                  <TableHead className="text-right">Tokens in / out</TableHead><TableHead className="text-right">Tok/s</TableHead>
                  <TableHead className="pr-4 text-right">Avg cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.spans.map((s) => (
                  <TableRow key={s.name}>
                    <TableCell className="pl-4 font-medium"><span className="inline-flex items-center gap-1.5"><Zap className="size-3.5 text-muted-foreground" />{s.name}</span></TableCell>
                    <TableCell className="text-right tabular-nums">{fmtInt(s.count)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtMs(s.p50)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtMs(s.p95)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmtInt(s.avgPromptTokens)} / {fmtInt(s.avgCompletionTokens)}</TableCell>
                    <TableCell className="text-right tabular-nums">{s.medianTokensPerSec == null ? "—" : s.medianTokensPerSec.toFixed(1)}</TableCell>
                    <TableCell className="pr-4 text-right tabular-nums">{fmtUsd(s.avgCostUsd)}</TableCell>
                  </TableRow>
                ))}
                {data.spans.length === 0 && (
                  <TableRow><TableCell colSpan={7} className="p-4 text-muted-foreground">No RAG answers in the last {data.days} days.</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </Card>
        </TabsContent>

        <TabsContent value="docs" className="mt-4">
          {data.docs.length === 0 ? (
            <EmptyState icon={FileText} title="No documents">Upload markdown, text, CSV or PDF files to build the knowledge base.</EmptyState>
          ) : (
            <Card className="gap-0 overflow-hidden py-0">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/40 hover:bg-muted/40">
                    <TableHead className="pl-4">Document</TableHead><TableHead>Status</TableHead>
                    <TableHead className="text-right">Size</TableHead><TableHead className="text-right">Chunks</TableHead>
                    <TableHead className="hidden text-right md:table-cell">Embed time</TableHead>
                    <TableHead className="pr-4 text-right">Added</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.docs.map((d) => {
                    const stats = d.stats as { embedMs?: number } | null;
                    return (
                      <TableRow key={d.id}>
                        <TableCell className="pl-4">
                          <span className="flex items-center gap-2"><FileText className="size-4 text-muted-foreground" />
                            <span className="truncate font-medium">{d.name}</span>
                            <Badge variant="outline" className="uppercase">{d.kind}</Badge>
                          </span>
                          {d.error && <span className="mt-0.5 block text-xs text-destructive">{d.error}</span>}
                        </TableCell>
                        <TableCell><Badge variant={DOC_BADGE[d.status] ?? "secondary"}>{d.status}</Badge></TableCell>
                        <TableCell className="text-right tabular-nums">{(d.sizeBytes / 1024).toFixed(1)} KB</TableCell>
                        <TableCell className="text-right tabular-nums">{fmtInt(d.chunkCount)}</TableCell>
                        <TableCell className="hidden text-right tabular-nums md:table-cell">{fmtMs(stats?.embedMs)}</TableCell>
                        <TableCell className="pr-4 text-right text-xs text-muted-foreground">{fmtAgo(d.createdAt)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </>
  );
}
