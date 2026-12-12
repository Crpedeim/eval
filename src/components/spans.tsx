import { CornerDownRight, FileText } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { fmtMs, fmtUsd } from "@/lib/format";

type SpanRow = {
  id: string;
  name: string;
  model: string | null;
  startedAt: Date | string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: unknown; // number, or a Prisma Decimal
  metadata: unknown;
  spanKey?: string | null;
  parentKey?: string | null;
  kind?: string | null;
  status?: string;
};

const isEstimated = (s: SpanRow) =>
  Boolean((s.metadata as { tokensEstimated?: boolean } | null)?.tokensEstimated);

/**
 * Depth-first order with depth, so children sit under their parent. Spans are already in
 * start order; siblings keep it. A span whose parent is missing is shown at the top level.
 */
export function spanTree<T extends SpanRow>(spans: T[]): { span: T; depth: number }[] {
  const keys = new Set(spans.flatMap((s) => (s.spanKey ? [s.spanKey] : [])));
  const children = new Map<string | null, T[]>();
  for (const s of spans) {
    const parent = s.parentKey && keys.has(s.parentKey) ? s.parentKey : null;
    children.set(parent, [...(children.get(parent) ?? []), s]);
  }
  const out: { span: T; depth: number }[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const s of children.get(parent) ?? []) {
      out.push({ span: s, depth });
      if (s.spanKey) visit(s.spanKey, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

const KIND_BAR: Record<string, string> = {
  agent: "bg-chart-1",
  llm: "bg-chart-4",
  tool: "bg-chart-3",
  retrieval: "bg-chart-2",
  turn: "bg-chart-1",
};

/** Waterfall of a trace's steps: nesting, timing bar, latency, tokens, tokens/sec and cost per step. */
export function SpansCard({ spans }: { spans: SpanRow[] }) {
  if (spans.length === 0) return null;
  const t0 = Math.min(...spans.map((s) => new Date(s.startedAt).getTime()));
  const end = Math.max(...spans.map((s) => new Date(s.startedAt).getTime() + s.latencyMs));
  const total = Math.max(end - t0, 1);
  const totalCost = spans.reduce((a, s) => a + Number(s.costUsd), 0);
  const rows = spanTree(spans);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Spans</CardTitle>
        <CardDescription>{spans.length} steps · {fmtMs(total)} wall clock · {fmtUsd(totalCost)}</CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <div className="min-w-[640px] text-sm">
          <div className="grid grid-cols-[minmax(180px,1.4fr)_minmax(200px,2fr)_80px_110px_88px] gap-3 border-b pb-2 text-xs font-medium text-muted-foreground">
            <span>Step</span><span>Timeline</span><span className="text-right">Latency</span>
            <span className="text-right">Tokens in / out</span><span className="text-right">Cost</span>
          </div>
          {rows.map(({ span: s, depth }) => {
            const offset = new Date(s.startedAt).getTime() - t0;
            const tps = s.completionTokens > 0 && s.latencyMs > 0 ? s.completionTokens / (s.latencyMs / 1000) : null;
            const error = s.status === "error";
            return (
              <div key={s.id} className="grid grid-cols-[minmax(180px,1.4fr)_minmax(200px,2fr)_80px_110px_88px] items-center gap-3 border-b py-2 last:border-0">
                <div className="min-w-0" style={{ paddingLeft: `${depth * 1.1}rem` }}>
                  <div className="flex items-center gap-1.5">
                    {depth > 0 && <CornerDownRight className="size-3.5 shrink-0 text-muted-foreground" />}
                    <span className="truncate font-medium">{s.name}</span>
                    {s.kind && <Badge variant="outline" className="h-4 px-1.5 text-[10px]">{s.kind}</Badge>}
                    {error && <Badge variant="destructive" className="h-4 px-1.5 text-[10px]">error</Badge>}
                  </div>
                  {s.model && <div className="truncate pl-0.5 font-mono text-[11px] text-muted-foreground">{s.model}</div>}
                </div>
                <div className="relative h-2.5 rounded-full bg-muted">
                  <div
                    className={cn("absolute h-2.5 rounded-full", error ? "bg-destructive" : KIND_BAR[s.kind ?? ""] ?? "bg-primary")}
                    style={{ left: `${(offset / total) * 100}%`, width: `${Math.max((s.latencyMs / total) * 100, 1.5)}%` }}
                    title={`${fmtMs(offset)} → ${fmtMs(offset + s.latencyMs)}`}
                  />
                </div>
                <span className="text-right tabular-nums">{fmtMs(s.latencyMs)}</span>
                <span className="text-right tabular-nums text-muted-foreground">
                  {s.promptTokens}{isEstimated(s) ? "*" : ""} / {s.completionTokens}
                  {tps !== null && <span className="block text-[11px]">{tps.toFixed(1)} tok/s</span>}
                </span>
                <span className="text-right tabular-nums">{fmtUsd(Number(s.costUsd))}</span>
              </div>
            );
          })}
        </div>
        {spans.some(isEstimated) && (
          <p className="mt-3 text-xs text-muted-foreground">* estimated (chars / 4): the embedding API reports no token usage.</p>
        )}
      </CardContent>
    </Card>
  );
}

type Citation = { n: number; documentName: string; idx: number; score: number };

export function CitationsCard({ metadata }: { metadata: unknown }) {
  const citations = (metadata as { citations?: Citation[] } | null)?.citations;
  if (!citations) return null;
  return (
    <Card>
      <CardHeader><CardTitle>Citations</CardTitle><CardDescription>Passages the answer cites</CardDescription></CardHeader>
      <CardContent>
        {citations.length === 0 ? (
          <p className="text-sm text-muted-foreground">The answer cites no passages.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {citations.map((c) => (
              <li key={c.n} className="flex items-center gap-2">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted font-mono text-xs">{c.n}</span>
                <FileText className="size-4 text-muted-foreground" />
                <span className="truncate">{c.documentName}</span>
                <span className="text-muted-foreground">chunk {c.idx}</span>
                <span className="ml-auto tabular-nums text-xs text-muted-foreground">similarity {c.score.toFixed(3)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
