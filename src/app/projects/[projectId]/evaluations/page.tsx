import { loadForPage } from "@/lib/page-auth";
import { parseRange } from "@/components/app/primitives";
import { EvaluationsView } from "@/components/views/evaluations-view";

export const metadata = { title: "Evaluations" };

export default async function EvaluationsPage({ params, searchParams }: PageProps<"/projects/[projectId]/evaluations">) {
  const { projectId } = await params;
  const days = parseRange((await searchParams).days as string | undefined);
  const data = await loadForPage(`/projects/${projectId}/evaluations`, (s) => s.evaluations(projectId, days));
  return <EvaluationsView data={data} ctx={{ basePath: `/projects/${projectId}`, readOnly: false }} />;
}
