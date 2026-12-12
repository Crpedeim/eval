import Link from "next/link";
import { ArrowRight, FolderPlus, KeyRound, Send, Sparkles } from "lucide-react";
import { auth } from "@/auth";
import { loadForPage } from "@/lib/page-auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Brand } from "@/components/app/brand";
import { ThemeToggle } from "@/components/app/theme-toggle";
import { UserMenu } from "@/components/app/user-menu";
import { NewProjectDialog } from "@/components/app/new-project-dialog";
import { PageHeader, Sparkline } from "@/components/app/primitives";
import { fmtAgo, fmtCompact, fmtPct, fmtUsd } from "@/lib/format";

export const metadata = { title: "Projects" };

export default async function ProjectsPage({ searchParams }: PageProps<"/projects">) {
  const sp = await searchParams;
  const [cards, session] = await Promise.all([loadForPage("/projects", (s) => s.projectCards()), auth()]);
  const u = session?.user;

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4">
          <Brand href="/projects" />
          <div className="ml-auto flex items-center gap-1">
            <Button asChild variant="ghost" size="sm" className="hidden sm:inline-flex"><Link href="/demo">Live demo</Link></Button>
            <ThemeToggle />
            {u && <UserMenu user={{ name: u.name ?? null, email: u.email ?? null, image: u.image ?? null }} />}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-8">
        <PageHeader
          title="Projects"
          description="Each project has its own API keys, traces, evaluators and documents."
          actions={cards.length > 0 && <NewProjectDialog defaultOpen={sp.new === "1"} />}
        />

        {cards.length === 0 ? (
          <Card className="overflow-hidden">
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Sparkles className="size-5 text-primary" /> Welcome. Three steps to your first graded trace</CardTitle>
              <CardDescription>Or look around the read-only <Link href="/demo" className="text-primary underline-offset-4 hover:underline">live demo</Link> first.</CardDescription>
            </CardHeader>
            <CardContent>
              <ol className="grid gap-4 md:grid-cols-3">
                {[
                  { icon: FolderPlus, title: "Create a project", body: "It holds your traces, evaluators and documents." },
                  { icon: KeyRound, title: "Create an API key", body: "Shown once; only its hash is stored." },
                  { icon: Send, title: "Send a trace", body: "POST /api/v1/traces. Cost and evaluations happen on the server." },
                ].map((s, i) => (
                  <li key={s.title} className="rounded-lg border p-4">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span className="flex size-6 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">{i + 1}</span>
                      {s.title}
                    </div>
                    <p className="mt-2 text-sm text-muted-foreground">{s.body}</p>
                  </li>
                ))}
              </ol>
              <div className="mt-6"><NewProjectDialog defaultOpen={sp.new === "1"} /></div>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {cards.map((p) => (
              <Link key={p.id} href={`/projects/${p.id}`} className="group">
                <Card className="h-full transition-colors group-hover:border-primary/40">
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <span className="flex size-8 items-center justify-center rounded-md bg-primary/10 text-xs font-semibold text-primary">
                        {p.name.slice(0, 2).toUpperCase()}
                      </span>
                      <span className="truncate">{p.name}</span>
                      <ArrowRight className="ml-auto size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                    </CardTitle>
                    <CardDescription>{p.lastTraceAt ? `Last trace ${fmtAgo(p.lastTraceAt)}` : "No traces yet"}</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <Sparkline values={p.spark} className="text-chart-1" />
                    <dl className="mt-3 grid grid-cols-3 gap-2 text-sm">
                      <div><dt className="text-xs text-muted-foreground">Traces 7d</dt><dd className="font-medium tabular-nums">{fmtCompact(p.traces7d)}</dd></div>
                      <div><dt className="text-xs text-muted-foreground">Pass rate</dt><dd className="font-medium tabular-nums">{fmtPct(p.passRate7d, 0)}</dd></div>
                      <div><dt className="text-xs text-muted-foreground">Spend 7d</dt><dd className="font-medium tabular-nums">{fmtUsd(p.cost7d)}</dd></div>
                    </dl>
                  </CardContent>
                </Card>
              </Link>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
