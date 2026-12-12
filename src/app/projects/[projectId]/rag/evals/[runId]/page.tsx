import { loadForPage } from "@/lib/page-auth";
import { EvalRunView, type RunFilter } from "@/components/views/eval-run-view";

export const metadata = { title: "Eval run" };

const FILTERS: RunFilter[] = ["all", "judge-failed", "missed"];

export default async function EvalRunPage({ params, searchParams }: PageProps<"/projects/[projectId]/rag/evals/[runId]">) {
  const { projectId, runId } = await params;
  const show = (await searchParams).show as string | undefined;
  const filter = FILTERS.includes(show as RunFilter) ? (show as RunFilter) : "all";
  const r = await loadForPage(`/projects/${projectId}/rag/evals/${runId}`, (s) => s.ragRun(projectId, runId));
  return <EvalRunView r={r} ctx={{ basePath: `/projects/${projectId}`, readOnly: false }} filter={filter} />;
}
