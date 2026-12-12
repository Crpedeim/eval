import { loadForPage } from "@/lib/page-auth";
import { parseTraceFilters } from "@/lib/trace-filters";
import { TracesView } from "@/components/views/traces-view";

export const metadata = { title: "Traces" };

export default async function TracesPage({ params, searchParams }: PageProps<"/projects/[projectId]/traces">) {
  const { projectId } = await params;
  const filters = parseTraceFilters(await searchParams);
  const data = await loadForPage(`/projects/${projectId}/traces`, (s) => s.tracesPage(projectId, filters));
  return <TracesView data={data} filters={filters} ctx={{ basePath: `/projects/${projectId}`, readOnly: false }} />;
}
