import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Brand } from "@/components/app/brand";

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background p-6 text-center">
      <Brand />
      <p className="font-mono text-sm text-muted-foreground">404</p>
      <h1 className="text-xl font-semibold">This page doesn&apos;t exist, or isn&apos;t yours to see</h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        Projects, traces and runs belonging to another organization also show this page.
      </p>
      <div className="flex gap-2">
        <Button asChild><Link href="/demo">Open the live demo</Link></Button>
        <Button asChild variant="outline"><Link href="/">Home</Link></Button>
      </div>
    </main>
  );
}
