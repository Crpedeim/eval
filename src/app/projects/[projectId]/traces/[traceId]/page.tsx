import { loadForPage } from "@/lib/page-auth";
import { TraceView } from "@/components/views/trace-view";

export const metadata = { title: "Trace" };

export default async function TracePage({ params }: PageProps<"/projects/[projectId]/traces/[traceId]">) {
  const { projectId, traceId } = await params;
  // One canonical URL: a trace is only served under its own project (404 otherwise).
  const t = await loadForPage(`/projects/${projectId}/traces/${traceId}`, (s) => s.traceInProject(projectId, traceId));
  return <TraceView t={t} ctx={{ basePath: `/projects/${projectId}`, readOnly: false }} />;
}
