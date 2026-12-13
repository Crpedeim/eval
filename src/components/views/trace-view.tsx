import Link from "next/link";
import { ArrowLeft, Clock, Coins, Cpu, Hash, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardAction } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CitationsCard, SpansCard } from "@/components/spans";
import { CopyButton } from "@/components/app/copy-button";
import { EmptyState, ScoreBar, evalState } from "@/components/app/primitives";
import { fmtDateTime, fmtInt, fmtMs, fmtScore, fmtUsd } from "@/lib/format";
import type { TraceDetail } from "@/lib/project-data";
import type { ViewContext } from "./overview-view";

function Chip({ icon: Icon, children }: { icon: React.ComponentType<{ className?: string }>; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs text-muted-foreground">
      <Icon className="size-3.5" />{children}
    </span>
  );
}

function TextPanel({ title, text }: { title: string; text: string }) {
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-sm">{title}</CardTitle>
        <CardAction><CopyButton value={text} label={`Copy ${title.toLowerCase()}`} /></CardAction>
      </CardHeader>
      <CardContent>
        <pre className="max-h-[28rem] overflow-auto rounded-md bg-muted/50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
          {text || <span className="text-muted-foreground">(empty)</span>}
        </pre>
      </CardContent>
    </Card>
  );
}

const STATE_BADGE = {
  pass: { variant: "success", label: "pass" },
  fail: { variant: "destructive", label: "fail" },
  error: { variant: "warning", label: "error" },
  pending: { variant: "secondary", label: "pending" },
  skipped: { variant: "outline", label: "skipped" },
} as const;

/** The retrieved passages a RAG trace carried: what the RAG evaluators judged against. */
function PassagesCard({ passages }: { passages: { content: string; source?: string }[] }) {
  return (
    <Card className="gap-3 py-4">
      <CardContent className="px-4">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <span className="text-sm font-medium">Retrieved passages</span>
          <span className="text-xs text-muted-foreground">{passages.length} · shown to the RAG evaluators as [1]…[{passages.length}]</span>
        </div>
        <ol className="space-y-2">
          {passages.map((p, i) => (
            <li key={i} className="flex gap-3 rounded-md bg-muted/50 p-3 text-sm">
              <span className="font-mono text-xs font-semibold text-primary">[{i + 1}]</span>
              <div className="min-w-0">
                {p.source && <div className="mb-0.5 font-mono text-[11px] text-muted-foreground">{p.source}</div>}
                <p className="line-clamp-4 whitespace-pre-line">{p.content}</p>
              </div>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

function EvalCard({ e }: { e: TraceDetail["evals"][number] }) {
  const state = evalState(e);
  const b = STATE_BADGE[state];
  const text = e.error ?? e.reasoning ?? "";
  return (
    <Card className="gap-3 py-4">
      <CardContent className="space-y-3 px-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate font-medium">{e.evaluator}</span>
              <Badge variant={b.variant}>{b.label}</Badge>
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {e.label.kind}{e.label.model && ` · ${e.label.model}`}
              {e.attempts > 1 && ` · ${e.attempts} attempts`}
            </div>
          </div>
          <div className="text-right">
            <div className="text-xl font-semibold tabular-nums">{e.status === "done" ? fmtScore(e.score) : "—"}</div>
            {e.threshold != null && <div className="text-[11px] text-muted-foreground">pass ≥ {e.threshold}</div>}
          </div>
        </div>
        {state !== "skipped" && <ScoreBar score={e.score} threshold={e.threshold} state={state} />}
        {text && (
          text.length > 220 ? (
            <details className="group text-sm">
              <summary className="cursor-pointer list-none text-muted-foreground [&::-webkit-details-marker]:hidden">
                <span className="line-clamp-2 group-open:hidden">{text}</span>
                <span className="mt-1 inline-block text-xs font-medium text-primary group-open:hidden">Show full reasoning</span>
              </summary>
              <p className={e.error ? "text-destructive" : "text-muted-foreground"}>{text}</p>
            </details>
          ) : (
            <p className={`text-sm ${e.error ? "text-destructive" : "text-muted-foreground"}`}>{text}</p>
          )
        )}
        {e.model && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 border-t pt-2 text-[11px] text-muted-foreground">
            <span className="font-mono">{e.model}</span>
            <span>{fmtInt(e.promptTokens)} in / {fmtInt(e.completionTokens)} out</span>
            <span>{fmtMs(e.latencyMs)}</span>
            <span>{fmtUsd(e.costUsd)}</span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function TraceView({ t, ctx }: { t: TraceDetail; ctx: ViewContext }) {
  const states = t.evals.map(evalState);
  const passed = states.filter((s) => s === "pass").length;
  const settled = states.filter((s) => s === "pass" || s === "fail").length;
  const pending = states.filter((s) => s === "pending").length;
  const skipped = states.filter((s) => s === "skipped").length;
  const judgeCost = t.evals.reduce((a, e) => a + (e.costUsd ?? 0), 0);
  const hasCitations = Boolean((t.metadata as { citations?: unknown } | null)?.citations);

  return (
    <>
      <Button asChild variant="ghost" size="sm" className="-ml-2 mb-2">
        <Link href={`${ctx.basePath}/traces`}><ArrowLeft /> Traces</Link>
      </Button>
      <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{t.name}</h1>
          <div className="mt-1 flex items-center gap-1 font-mono text-xs text-muted-foreground">
            {t.id}<CopyButton value={t.id} label="Copy trace id" className="size-6" />
          </div>
        </div>
        {t.evals.length > 0 && (
          <Badge variant={states.some((s) => s === "fail") ? "destructive" : states.some((s) => s === "error") ? "warning" : settled > 0 && passed === settled && pending === 0 ? "success" : "secondary"} className="h-7 px-3 text-sm">
            <ShieldCheck />
            {settled === 0 && pending > 0
              ? `${pending} evaluation${pending === 1 ? "" : "s"} pending`
              : `${passed}/${settled} evaluations passed${pending ? ` · ${pending} pending` : ""}${skipped ? ` · ${skipped} skipped` : ""}`}
          </Badge>
        )}
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        <Chip icon={Cpu}><span className="font-mono">{t.model}</span></Chip>
        <Chip icon={Clock}>{fmtMs(t.latencyMs)}</Chip>
        <Chip icon={Coins}>{fmtUsd(t.costUsd)}{judgeCost > 0 && ` + ${fmtUsd(judgeCost)} judges`}</Chip>
        <Chip icon={Hash}>{fmtInt(t.promptTokens)} in / {fmtInt(t.completionTokens)} out</Chip>
        <Chip icon={Clock}>{fmtDateTime(t.createdAt)}</Chip>
      </div>

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Input &amp; output</TabsTrigger>
          <TabsTrigger value="spans">Spans{t.spans.length > 0 && ` (${t.spans.length})`}</TabsTrigger>
          <TabsTrigger value="evals">Evaluations{t.evals.length > 0 && ` (${t.evals.length})`}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4 space-y-4">
          {hasCitations && <CitationsCard metadata={t.metadata} />}
          <div className="grid gap-4 xl:grid-cols-2">
            <TextPanel title="Input" text={t.input} />
            <TextPanel title="Output" text={t.output} />
          </div>
          {!hasCitations && t.passages && <PassagesCard passages={t.passages} />}
        </TabsContent>

        <TabsContent value="spans" className="mt-4">
          {t.spans.length ? <SpansCard spans={t.spans} /> : (
            <EmptyState icon={Hash} title="No spans">This trace was sent without a spans array.</EmptyState>
          )}
        </TabsContent>

        <TabsContent value="evals" className="mt-4">
          {t.evals.length ? (
            <div className="grid gap-4 md:grid-cols-2">{t.evals.map((e) => <EvalCard key={e.id} e={e} />)}</div>
          ) : (
            <EmptyState icon={ShieldCheck} title="No evaluations">No evaluator matched this trace&apos;s name.</EmptyState>
          )}
        </TabsContent>
      </Tabs>
    </>
  );
}
