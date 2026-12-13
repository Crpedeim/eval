import Link from "next/link";
import { notFound } from "next/navigation";
import { Info } from "lucide-react";
import { auth } from "@/auth";
import { demoProject } from "@/lib/demo";
import { AppShell } from "@/components/app/app-shell";

export const metadata = { title: { default: "Live demo", template: "%s · Live demo · Eval Platform" } };

export default async function DemoLayout({ children }: LayoutProps<"/demo">) {
  const [project, session] = await Promise.all([demoProject(), auth()]);
  if (!project) notFound();
  const u = session?.user;
  return (
    <AppShell
      basePath="/demo"
      project={project}
      demo
      user={u ? { name: u.name ?? null, email: u.email ?? null, image: u.image ?? null } : null}
    >
      <div className="mb-5 flex items-start gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2.5 text-sm">
        <Info className="mt-0.5 size-4 shrink-0 text-primary" />
        <p className="text-muted-foreground">
          <span className="font-medium text-foreground">Public demo, read-only.</span>{" "}
          Trace contents are synthetic sample data; the assertion results, LLM-judge verdicts and RAG answers were
          produced by the platform itself. <Link href="/login?callbackUrl=%2Fprojects" prefetch={false} className="font-medium text-primary underline-offset-4 hover:underline">Sign in with GitHub</Link> to
          create your own project.
        </p>
      </div>
      {children}
    </AppShell>
  );
}
