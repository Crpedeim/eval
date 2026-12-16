import Link from "next/link";
import { ChevronDown, ChevronLeft, ChevronRight, ListTree, Network, Search, X } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState, PageHeader, SegmentedLinks } from "@/components/app/primitives";
import { EvalSummary } from "@/components/app/eval-summary";
import { fmtAgo, fmtCompact, fmtInt, fmtMs, fmtUsd } from "@/lib/format";
import type { ProjectTraces, TraceFilters } from "@/lib/project-data";
import type { ViewContext } from "./overview-view";

const RESULTS = [
  { value: "", label: "All" },
  { value: "pass", label: "Passed" },
  { value: "fail", label: "Failed" },
  { value: "error", label: "Errored" },
  { value: "pending", label: "Pending" },
] as const;

export function TracesView({ data, filters, ctx }: { data: ProjectTraces; filters: TraceFilters; ctx: ViewContext }) {
  const base = `${ctx.basePath}/traces`;
  const href = (over: Partial<Record<"q" | "model" | "result" | "page" | "experiment", string | undefined>>) => {
    const merged = { q: filters.q, model: filters.model, result: filters.result, experiment: filters.experiment, page: undefined, ...over };
    const qs = new URLSearchParams(Object.entries(merged).filter(([, v]) => v) as [string, string][]).toString();
    return qs ? `${base}?${qs}` : base;
  };
  const filtered = Boolean(filters.q || filters.model || filters.result);
  const from = (data.page - 1) * data.perPage + 1;

  return (
    <>
      <PageHeader title="Traces" description={`${fmtInt(data.total)} trace${data.total === 1 ? "" : "s"}${filtered ? " match these filters" : ""}`} />
      {filters.experiment && (
        <p className="mb-4 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          Showing the traces of CI gate run <span className="font-mono">{filters.experiment}</span>. Gate runs are kept out of
          production metrics.{" "}
          <a href={href({ experiment: undefined })} className="font-medium text-primary underline-offset-4 hover:underline">Show production traces</a>
        </p>
      )}

      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center">
        <form action={base} className="relative w-full lg:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input name="q" defaultValue={filters.q} placeholder="Search name or trace id" className="pl-8" />
          {filters.model && <input type="hidden" name="model" value={filters.model} />}
          {filters.result && <input type="hidden" name="result" value={filters.result} />}
          {filters.experiment && <input type="hidden" name="experiment" value={filters.experiment} />}
        </form>
        <SegmentedLinks value={filters.result ?? ""} items={RESULTS.map((r) => ({ ...r, href: href({ result: r.value || undefined }) }))} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="w-fit">
              {filters.model ?? "All models"} <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem asChild><Link href={href({ model: undefined })}>All models</Link></DropdownMenuItem>
            {data.models.map((m) => (
              <DropdownMenuItem key={m} asChild><Link href={href({ model: m })} className="font-mono text-xs">{m}</Link></DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {filtered && (
          <Button asChild variant="ghost" size="sm" className="w-fit"><Link href={base}><X /> Clear</Link></Button>
        )}
      </div>

      {data.rows.length === 0 ? (
        <EmptyState icon={ListTree} title={filtered ? "No traces match these filters" : "No traces yet"}>
          {filtered ? "Try a different search or clear the filters." : "Traces sent to POST /api/v1/traces appear here."}
        </EmptyState>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableHead className="pl-4">Trace</TableHead>
                <TableHead className="hidden md:table-cell">Model</TableHead>
                <TableHead className="text-right">Latency</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Tokens</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead>Evaluations</TableHead>
                <TableHead className="hidden pr-4 text-right lg:table-cell">When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.rows.map((t) => (
                <TableRow key={t.id} className="relative">
                  <TableCell className="max-w-64 pl-4">
                    {/* the link's ::after covers the row, so the whole row is clickable */}
                    <Link href={`${base}/${t.id}`} className="font-medium after:absolute after:inset-0 hover:underline">
                      {t.name}
                    </Link>
                    <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
                      <span className="truncate">{t.id}</span>
                      {t.spans > 0 && <span className="inline-flex shrink-0 items-center gap-0.5"><Network className="size-3" />{t.spans}</span>}
                    </div>
                  </TableCell>
                  <TableCell className="hidden font-mono text-xs text-muted-foreground md:table-cell">{t.model}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtMs(t.latencyMs)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">{fmtCompact(t.tokens)}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtUsd(t.costUsd)}</TableCell>
                  <TableCell className="relative z-10 w-0"><EvalSummary runs={t.evals} /></TableCell>
                  <TableCell className="hidden pr-4 text-right text-xs text-muted-foreground lg:table-cell">{fmtAgo(t.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <div className="flex items-center justify-between border-t px-4 py-2.5 text-sm text-muted-foreground">
            <span className="tabular-nums">{fmtInt(from)}–{fmtInt(from + data.rows.length - 1)} of {fmtInt(data.total)}</span>
            <div className="flex gap-1">
              <Button asChild={data.page > 1} variant="outline" size="icon-sm" disabled={data.page <= 1} aria-label="Previous page">
                {data.page > 1 ? <Link href={href({ page: String(data.page - 1) })}><ChevronLeft /></Link> : <ChevronLeft />}
              </Button>
              <Button asChild={data.page < data.pages} variant="outline" size="icon-sm" disabled={data.page >= data.pages} aria-label="Next page">
                {data.page < data.pages ? <Link href={href({ page: String(data.page + 1) })}><ChevronRight /></Link> : <ChevronRight />}
              </Button>
            </div>
          </div>
        </Card>
      )}
    </>
  );
}
