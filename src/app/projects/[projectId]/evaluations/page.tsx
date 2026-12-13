import { loadForPage } from "@/lib/page-auth";
import { parseRange } from "@/components/app/primitives";
import { EvaluationsView } from "@/components/views/evaluations-view";
import { judgeModels, MAX_EVALUATORS } from "@/lib/evaluator-admin";

export const metadata = { title: "Evaluations" };

export default async function EvaluationsPage({ params, searchParams }: PageProps<"/projects/[projectId]/evaluations">) {
  const { projectId } = await params;
  const days = parseRange((await searchParams).days as string | undefined);
  const { data, traces, usage } = await loadForPage(`/projects/${projectId}/evaluations`, async (s) => {
    const [data, traces, usage] = await Promise.all([s.evaluations(projectId, days), s.testTraceChoices(projectId), s.judgeUsage(projectId)]);
    return { data, traces, usage };
  });
  return (
    <EvaluationsView
      data={data}
      ctx={{ basePath: `/projects/${projectId}`, readOnly: false }}
      manage={{ projectId, traces, usage, models: judgeModels(), maxEvaluators: MAX_EVALUATORS }}
    />
  );
}
