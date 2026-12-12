"use client";

import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/app/primitives";

export default function ProjectError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <EmptyState
      icon={TriangleAlert}
      title="Something went wrong loading this page"
      action={<Button onClick={reset}>Try again</Button>}
    >
      {error.digest ? <span className="font-mono text-xs">ref {error.digest}</span> : "Please try again in a moment."}
    </EmptyState>
  );
}
