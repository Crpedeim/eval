import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight, BookOpenText, Boxes, ChartNoAxesCombined, Database, FlaskConical, KeyRound, ListTree, Network,
  Send, ShieldCheck, Workflow,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Brand } from "@/components/app/brand";
import { GithubIcon } from "@/components/app/github-icon";
import { ThemeToggle } from "@/components/app/theme-toggle";

const REPO = "https://github.com/Crpedeim/eval";

const FEATURES = [
  { icon: Network, title: "Traces and multi-agent spans", body: "POST one JSON document per run: model, tokens, latency, and an optional span tree (agents, LLM calls, tools). Cost is computed on the server from a price table." },
  { icon: ShieldCheck, title: "Evaluation in the background", body: "Every trace queues its evaluators in the same database transaction. A worker runs assertions and LLM judges with retries, idempotent claims and a dead-letter queue." },
  { icon: BookOpenText, title: "RAG with citations", body: "Upload markdown, CSV or PDF; the worker chunks and embeds it into pgvector. Answers cite numbered passages, and every answer is a traced, judged request." },
  { icon: FlaskConical, title: "RAG evaluation", body: "Run a labelled question set from the UI: recall@k, MRR, faithfulness and relevance judges, latency, tokens/sec and cost per answer including the judges." },
  { icon: ChartNoAxesCombined, title: "Cost, latency and quality", body: "Daily volume, spend, tokens, p50/p95 latency, pass rate per evaluator with trends, and the latest failures, per project." },
  { icon: KeyRound, title: "Multi-tenant by design", body: "Organizations, projects and API keys (only hashes stored). Every query is scoped to the caller's organizations; other tenants' data is a 404." },
];

const RESULTS = [
  { value: "0.974", label: "recall@5 on 150 HotpotQA questions", note: "public multi-hop benchmark, vector retrieval" },
  { value: "258 ms", label: "p50 trace ingest, server-side", note: "trace + spans + eval jobs in one transaction" },
  { value: "$0.0044", label: "per evaluated RAG answer", note: "answer plus two LLM-judge calls" },
  { value: "1-click", label: "GitHub sign-in", note: "or browse the read-only demo, no account" },
];

const STEPS = [
  { icon: Send, title: "Your app", body: "POST /api/v1/traces" },
  { icon: Database, title: "Postgres", body: "trace + eval jobs, one transaction" },
  { icon: Workflow, title: "Worker", body: "assertions, LLM judges, retries" },
  { icon: ListTree, title: "Dashboard", body: "cost, latency, pass rates" },
];

const STACK = ["Next.js 16", "React 19", "TypeScript", "Tailwind 4", "shadcn/ui", "Postgres + pgvector", "Prisma 7", "pg-boss", "Auth.js", "Gemini", "Cloud Run"];

const SHOTS = [
  { src: "/screenshots/ui-traces.png", alt: "Traces list with search, filters and one compact evaluation summary per row", caption: "Traces: filter by result and model; every row summarises its evaluations" },
  { src: "/screenshots/ui-trace.png", alt: "A multi-agent trace with its span tree and evaluation cards", caption: "A multi-agent run: span tree, per-span model, tokens and cost" },
  { src: "/screenshots/ui-eval-run.png", alt: "A RAG evaluation run with grouped metrics and expandable questions", caption: "RAG eval run: retrieval, answer quality, performance and cost" },
];

export default function Home() {
  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-20 border-b bg-background/80 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4">
          <Brand />
          <nav className="ml-6 hidden items-center gap-1 text-sm md:flex">
            <Button asChild variant="ghost" size="sm"><Link href="/demo">Live demo</Link></Button>
            <Button asChild variant="ghost" size="sm"><a href={`${REPO}/blob/main/docs/TRACING_API.md`}>Tracing API</a></Button>
            <Button asChild variant="ghost" size="sm"><a href={REPO}>Source</a></Button>
          </nav>
          <div className="ml-auto flex items-center gap-1">
            <ThemeToggle />
            <Button asChild size="sm"><Link href="/login" prefetch={false}><GithubIcon className="size-4" /> Sign in</Link></Button>
          </div>
        </div>
      </header>

      <main>
        <section className="relative overflow-hidden">
          <div aria-hidden className="pointer-events-none absolute inset-x-0 -top-40 -z-10 flex justify-center">
            <div className="h-[28rem] w-[56rem] rounded-full bg-primary/15 blur-3xl" />
          </div>
          <div className="mx-auto max-w-6xl px-4 pt-16 pb-10 text-center sm:pt-24">
            <Badge variant="outline" className="mb-5 h-6 px-3"><Boxes /> LLM evaluation &amp; observability</Badge>
            <h1 className="mx-auto max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl">
              Log, grade and debug your LLM calls
            </h1>
            <p className="mx-auto mt-5 max-w-2xl text-lg text-pretty text-muted-foreground">
              Send traces from your app, including multi-agent runs. They are scored by assertions and LLM judges in the
              background, and you see cost, latency and quality per project. A RAG pipeline is built in, and you can
              evaluate it end to end.
            </p>
            <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
              <Button asChild size="lg" className="h-11 px-5 text-base"><Link href="/demo">View live demo <ArrowRight /></Link></Button>
              <Button asChild size="lg" variant="outline" className="h-11 px-5 text-base">
                <Link href="/login" prefetch={false}><GithubIcon className="size-4" /> Sign in with GitHub</Link>
              </Button>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">The demo is public and read-only. No account needed.</p>
          </div>

          <div className="mx-auto max-w-6xl px-4 pb-16">
            <div className="overflow-hidden rounded-xl border bg-card shadow-2xl shadow-primary/10">
              <div className="flex items-center gap-1.5 border-b bg-muted/50 px-3 py-2">
                <span className="size-2.5 rounded-full bg-muted-foreground/30" /><span className="size-2.5 rounded-full bg-muted-foreground/30" /><span className="size-2.5 rounded-full bg-muted-foreground/30" />
                <span className="ml-3 truncate font-mono text-[11px] text-muted-foreground">/demo · Overview</span>
              </div>
              <Image src="/screenshots/ui-overview.png" alt="Project overview: KPI cards with deltas and sparklines, trace volume, evaluator health" width={2560} height={1600} priority sizes="(max-width: 1152px) 100vw, 1152px" className="h-auto w-full" />
            </div>
          </div>
        </section>

        <section className="border-y bg-muted/30">
          <div className="mx-auto grid max-w-6xl gap-px px-4 py-10 sm:grid-cols-2 lg:grid-cols-4">
            {RESULTS.map((r) => (
              <div key={r.label} className="px-2 py-3">
                <div className="text-3xl font-semibold tracking-tight tabular-nums">{r.value}</div>
                <div className="mt-1 text-sm font-medium">{r.label}</div>
                <div className="text-xs text-muted-foreground">{r.note}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-20">
          <h2 className="text-center text-3xl font-semibold tracking-tight">How it works</h2>
          <p className="mx-auto mt-3 max-w-2xl text-center text-muted-foreground">
            The trace, its evaluation records and their queue jobs are written in one Postgres transaction, so a trace
            can never exist without its evaluations. A separate worker drains the queue.
          </p>
          <ol className="mt-10 grid gap-3 md:grid-cols-4">
            {STEPS.map((s, i) => (
              <li key={s.title} className="relative rounded-xl border bg-card p-5">
                <div className="flex size-9 items-center justify-center rounded-lg bg-primary/10 text-primary"><s.icon className="size-5" /></div>
                <div className="mt-3 font-medium">{s.title}</div>
                <div className="mt-1 text-sm text-muted-foreground">{s.body}</div>
                {i < STEPS.length - 1 && (
                  <ArrowRight className="absolute top-1/2 -right-3 z-10 hidden size-5 -translate-y-1/2 rounded-full bg-background text-muted-foreground md:block" />
                )}
              </li>
            ))}
          </ol>
        </section>

        <section className="mx-auto max-w-6xl px-4 pb-20">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((f) => (
              <div key={f.title} className="rounded-xl border bg-card p-6">
                <f.icon className="size-5 text-primary" />
                <h3 className="mt-3 font-medium">{f.title}</h3>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{f.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="mx-auto max-w-6xl space-y-12 px-4 pb-20">
          {SHOTS.map((s) => (
            <figure key={s.src}>
              <div className="overflow-hidden rounded-xl border shadow-lg">
                <Image src={s.src} alt={s.alt} width={2560} height={1600} sizes="(max-width: 1152px) 100vw, 1152px" className="h-auto w-full" />
              </div>
              <figcaption className="mt-3 text-center text-sm text-muted-foreground">{s.caption}</figcaption>
            </figure>
          ))}
        </section>

        <section className="border-t">
          <div className="mx-auto flex max-w-6xl flex-col items-center gap-6 px-4 py-16 text-center">
            <h2 className="text-2xl font-semibold tracking-tight">Built with</h2>
            <div className="flex max-w-3xl flex-wrap justify-center gap-2">
              {STACK.map((s) => <Badge key={s} variant="secondary" className="h-7 px-3 text-sm">{s}</Badge>)}
            </div>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Button asChild size="lg"><Link href="/demo">Open the demo <ArrowRight /></Link></Button>
              <Button asChild size="lg" variant="outline"><a href={REPO}><GithubIcon className="size-4" /> Read the source</a></Button>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 py-6 text-sm text-muted-foreground sm:flex-row">
          <Brand className="text-foreground" />
          <span>Next.js on Google Cloud Run · Neon Postgres</span>
        </div>
      </footer>
    </div>
  );
}
