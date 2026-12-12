import { notFound } from "next/navigation";
import { demoRagRun } from "@/lib/demo";
import { EvalRunView, type RunFilter } from "@/components/views/eval-run-view";

export const metadata = { title: "Eval run" };

const FILTERS: RunFilter[] = ["all", "judge-failed", "missed"];

export default async function DemoEvalRunPage({ params, searchParams }: PageProps<"/demo/rag/evals/[runId]">) {
  const { runId } = await params;
  const show = (await searchParams).show as string | undefined;
  const r = await demoRagRun(runId);
  if (!r) notFound();
  return <EvalRunView r={r} ctx={{ basePath: "/demo", readOnly: true }} filter={FILTERS.includes(show as RunFilter) ? (show as RunFilter) : "all"} />;
}
