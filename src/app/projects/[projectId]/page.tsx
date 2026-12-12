import { loadForPage } from "@/lib/page-auth";
import { parseRange } from "@/components/app/primitives";
import { OverviewView } from "@/components/views/overview-view";

export const metadata = { title: "Overview" };

export default async function ProjectOverviewPage({ params, searchParams }: PageProps<"/projects/[projectId]">) {
  const { projectId } = await params;
  const days = parseRange((await searchParams).days as string | undefined);
  const data = await loadForPage(`/projects/${projectId}`, (s) => s.overview(projectId, days));
  return <OverviewView data={data} ctx={{ basePath: `/projects/${projectId}`, readOnly: false }} />;
}
