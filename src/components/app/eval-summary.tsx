import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fmtScore } from "@/lib/format";
import { evalState, StatusDot } from "./primitives";

export type EvalRunLite = { evaluator: string; status: string; passed: boolean | null; score: number | null };

/**
 * One compact cell for all of a trace's evaluations: a dot per evaluator and "passed/total",
 * with the names and scores in a tooltip. Replaces one badge per evaluator per row.
 */
export function EvalSummary({ runs }: { runs: EvalRunLite[] }) {
  if (runs.length === 0) return <span className="text-xs text-muted-foreground">—</span>;
  const states = runs.map(evalState);
  const settled = states.filter((s) => s === "pass" || s === "fail").length;
  const passed = states.filter((s) => s === "pass").length;
  const pending = states.filter((s) => s === "pending").length;
  const label = pending === runs.length ? "pending" : settled === 0 && pending === 0 ? "skipped" : `${passed}/${settled}`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex items-center gap-2 rounded-md px-1 py-0.5 hover:bg-muted">
          <span className="flex gap-1">{states.map((s, i) => <StatusDot key={i} state={s} />)}</span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {label}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="min-w-48">
        <ul className="space-y-1">
          {runs.map((r, i) => (
            <li key={i} className="flex items-center gap-2">
              <StatusDot state={states[i]} />
              <span className="flex-1">{r.evaluator}</span>
              <span className="tabular-nums opacity-80">{r.status === "done" ? fmtScore(r.score) : r.status}</span>
            </li>
          ))}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}
