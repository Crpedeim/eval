import Link from "next/link";
import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";

/** Page title row: title, optional description, actions on the right. */
export function PageHeader({ title, description, actions }: { title: string; description?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="truncate text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Minimal SVG sparkline; renders on the server, no chart library needed. */
export function Sparkline({ values, className, area = true }: { values: number[]; className?: string; area?: boolean }) {
  if (values.length < 2) return <div className={cn("h-8", className)} />;
  const w = 100, h = 28, max = Math.max(...values), min = Math.min(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * w, h - 2 - ((v - min) / span) * (h - 4)] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className={cn("h-8 w-full overflow-visible", className)} aria-hidden>
      {area && <path d={`${line} L${w},${h} L0,${h} Z`} className="fill-current opacity-10" />}
      <path d={line} className="fill-none stroke-current" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * Headline number with its change vs the previous period. `goodWhen` says which direction is
 * good, so a cost increase is shown in red and a pass-rate increase in green.
 */
export function KpiCard({
  label, value, sub, change, goodWhen = "up", spark, icon: Icon, tone = "text-primary",
}: {
  label: string;
  value: string;
  sub?: string;
  change?: number | null;
  goodWhen?: "up" | "down" | "neutral";
  spark?: number[];
  icon?: LucideIcon;
  tone?: string;
}) {
  const good = change == null || goodWhen === "neutral" ? null : goodWhen === "up" ? change > 0 : change < 0;
  const DeltaIcon = change == null || Math.abs(change) < 0.0005 ? Minus : change > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-4">
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>{label}</span>
          {Icon && <Icon className="size-4" />}
        </div>
        <div className="mt-1.5 flex items-baseline gap-2">
          <span className="text-2xl font-semibold tabular-nums tracking-tight">{value}</span>
          {change != null && (
            <span className={cn("inline-flex items-center text-xs font-medium tabular-nums",
              good === null ? "text-muted-foreground" : good ? "text-success" : "text-destructive")}>
              <DeltaIcon className="size-3.5" />
              {Math.abs(change * 100).toFixed(Math.abs(change) < 0.1 ? 1 : 0)}%
            </span>
          )}
        </div>
        {sub && <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div>}
        {spark && <Sparkline values={spark} className={cn("mt-2", tone)} />}
      </CardContent>
    </Card>
  );
}

export type EvalState = "pass" | "fail" | "error" | "pending" | "skipped";

export const evalState = (r: { status: string; passed: boolean | null }): EvalState =>
  r.status === "failed" ? "error"
    : r.status === "skipped" ? "skipped"
    : r.status !== "done" ? "pending"
    : r.passed ? "pass" : "fail";

const DOT: Record<EvalState, string> = {
  pass: "bg-success",
  fail: "bg-destructive",
  error: "bg-warning",
  pending: "bg-muted-foreground/40",
  // hollow: settled, but without a verdict
  skipped: "border border-muted-foreground/60 bg-transparent",
};

export function StatusDot({ state, className }: { state: EvalState; className?: string }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", DOT[state], className)} aria-label={state} />;
}

/** 0–1 score as a bar, with the pass threshold marked. */
export function ScoreBar({ score, threshold, state }: { score: number | null; threshold?: number | null; state: EvalState }) {
  const pct = score == null ? 0 : Math.max(0, Math.min(1, score)) * 100;
  return (
    <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div className={cn("h-full rounded-full", DOT[state])} style={{ width: `${pct}%` }} />
      {threshold != null && (
        <div className="absolute inset-y-0 w-px bg-foreground/60" style={{ left: `${threshold * 100}%` }} title={`threshold ${threshold}`} />
      )}
    </div>
  );
}

export function EmptyState({ icon: Icon, title, children, action }: { icon: LucideIcon; title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-12 text-center">
      <div className="flex size-10 items-center justify-center rounded-full bg-muted"><Icon className="size-5 text-muted-foreground" /></div>
      <h3 className="mt-3 text-sm font-medium">{title}</h3>
      {children && <div className="mt-1 max-w-sm text-sm text-muted-foreground">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** Segmented control made of links, so the selection lives in the URL. */
export function SegmentedLinks({ items, value }: { items: { label: string; value: string; href: string }[]; value: string }) {
  return (
    <div className="inline-flex rounded-lg border bg-muted/50 p-0.5 text-sm">
      {items.map((it) => (
        <Link key={it.value} href={it.href} scroll={false}
              className={cn("rounded-md px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground",
                it.value === value && "bg-background font-medium text-foreground shadow-sm")}>
          {it.label}
        </Link>
      ))}
    </div>
  );
}

export const RANGES = [7, 14, 30, 90] as const;
export const parseRange = (v: string | undefined, fallback = 14) => {
  const n = Number(v);
  return (RANGES as readonly number[]).includes(n) ? n : fallback;
};

export function RangeTabs({ days, hrefFor }: { days: number; hrefFor: (d: number) => string }) {
  return <SegmentedLinks value={String(days)} items={RANGES.map((d) => ({ label: `${d}d`, value: String(d), href: hrefFor(d) }))} />;
}
