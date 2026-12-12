import Link from "next/link";
import { cn } from "@/lib/utils";

/** Logo mark + wordmark. The mark is a small inline SVG: a check inside a ring (graded traces). */
export function Brand({ href = "/", className, compact = false }: { href?: string; className?: string; compact?: boolean }) {
  return (
    <Link href={href} className={cn("flex items-center gap-2 font-semibold tracking-tight", className)}>
      <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden>
          <circle cx="12" cy="12" r="8" opacity={0.45} />
          <path d="m8.5 12.5 2.3 2.3 4.7-5.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      {!compact && <span>Eval Platform</span>}
    </Link>
  );
}
