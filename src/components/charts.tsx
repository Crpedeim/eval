"use client";

import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import {
  ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig,
} from "@/components/ui/chart";

/** Theme-aware charts on shadcn's Recharts wrapper: colours come from --chart-N tokens. */

type TimePoint = { bucket: string; traces: number; costUsd: number; promptTokens: number; completionTokens: number };
type LatencyPoint = { bucket: string; p50: number | null; p95: number | null };

const day = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
};
const compact = (v: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);

const volumeConfig = {
  traces: { label: "Traces", color: "var(--chart-1)" },
} satisfies ChartConfig;

export function VolumeChart({ data }: { data: TimePoint[] }) {
  return (
    <ChartContainer config={volumeConfig} className="aspect-auto h-60 w-full">
      <AreaChart data={data} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
        <defs>
          <linearGradient id="fill-traces" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="var(--color-traces)" stopOpacity={0.35} />
            <stop offset="95%" stopColor="var(--color-traces)" stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={day} />
        <YAxis tickLine={false} axisLine={false} width={44} tickFormatter={compact} allowDecimals={false} />
        <ChartTooltip cursor={false} content={<ChartTooltipContent labelFormatter={(v) => day(String(v))} indicator="line" />} />
        <Area dataKey="traces" type="monotone" fill="url(#fill-traces)" stroke="var(--color-traces)" strokeWidth={2} />
      </AreaChart>
    </ChartContainer>
  );
}

const costConfig = { costUsd: { label: "Cost (USD)", color: "var(--chart-2)" } } satisfies ChartConfig;

export function CostChart({ data }: { data: TimePoint[] }) {
  return (
    <ChartContainer config={costConfig} className="aspect-auto h-60 w-full">
      <BarChart data={data} margin={{ top: 8, right: 8, left: -4, bottom: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={day} />
        <YAxis tickLine={false} axisLine={false} width={52} tickFormatter={(v) => `$${Number(v).toFixed(v >= 10 ? 0 : 2)}`} />
        <ChartTooltip
          cursor={false}
          content={<ChartTooltipContent labelFormatter={(v) => day(String(v))} formatter={(v) => `$${Number(v).toFixed(4)}`} />}
        />
        <Bar dataKey="costUsd" fill="var(--color-costUsd)" radius={[4, 4, 0, 0]} />
      </BarChart>
    </ChartContainer>
  );
}

const tokenConfig = {
  promptTokens: { label: "Prompt", color: "var(--chart-4)" },
  completionTokens: { label: "Completion", color: "var(--chart-1)" },
} satisfies ChartConfig;

export function TokenChart({ data }: { data: TimePoint[] }) {
  return (
    <ChartContainer config={tokenConfig} className="aspect-auto h-60 w-full">
      <BarChart data={data} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={day} />
        <YAxis tickLine={false} axisLine={false} width={44} tickFormatter={compact} />
        <ChartTooltip cursor={false} content={<ChartTooltipContent labelFormatter={(v) => day(String(v))} />} />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="promptTokens" stackId="t" fill="var(--color-promptTokens)" />
        <Bar dataKey="completionTokens" stackId="t" fill="var(--color-completionTokens)" radius={[4, 4, 0, 0]} />
      </BarChart>
    </ChartContainer>
  );
}

const latencyConfig = {
  p50: { label: "p50", color: "var(--chart-4)" },
  p95: { label: "p95", color: "var(--chart-5)" },
} satisfies ChartConfig;

export function LatencyChart({ data }: { data: LatencyPoint[] }) {
  return (
    <ChartContainer config={latencyConfig} className="aspect-auto h-60 w-full">
      <LineChart data={data} margin={{ top: 8, right: 8, left: -4, bottom: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={day} />
        <YAxis tickLine={false} axisLine={false} width={52} tickFormatter={(v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v}ms`)} />
        <ChartTooltip
          cursor={false}
          content={<ChartTooltipContent labelFormatter={(v) => day(String(v))} formatter={(v, n) => `${n} ${Math.round(Number(v))} ms`} />}
        />
        <ChartLegend content={<ChartLegendContent />} />
        <Line dataKey="p50" type="monotone" stroke="var(--color-p50)" strokeWidth={2} dot={false} connectNulls />
        <Line dataKey="p95" type="monotone" stroke="var(--color-p95)" strokeWidth={2} dot={false} connectNulls strokeDasharray="4 3" />
      </LineChart>
    </ChartContainer>
  );
}

const passConfig = { passRate: { label: "Pass rate", color: "var(--chart-2)" } } satisfies ChartConfig;

/** Small pass-rate trend for an evaluator card (0–100%). */
export function PassTrendChart({ data }: { data: { bucket: string; passRate: number | null }[] }) {
  const shaped = data.map((d) => ({ bucket: d.bucket, passRate: d.passRate === null ? null : Math.round(d.passRate * 1000) / 10 }));
  return (
    <ChartContainer config={passConfig} className="aspect-auto h-24 w-full">
      <LineChart data={shaped} margin={{ top: 6, right: 4, left: 4, bottom: 0 }}>
        <YAxis hide domain={[0, 100]} />
        <XAxis dataKey="bucket" hide />
        <ChartTooltip cursor={false} content={<ChartTooltipContent labelFormatter={(v) => day(String(v))} formatter={(v) => `${v}% passed`} hideIndicator />} />
        <Line dataKey="passRate" type="monotone" stroke="var(--color-passRate)" strokeWidth={2} dot={{ r: 2 }} connectNulls />
      </LineChart>
    </ChartContainer>
  );
}
