import { notFound } from "next/navigation";
import { demoTraces } from "@/lib/demo";
import { parseTraceFilters } from "@/lib/trace-filters";
import { TracesView } from "@/components/views/traces-view";

export const metadata = { title: "Traces" };

export default async function DemoTracesPage({ searchParams }: PageProps<"/demo/traces">) {
  const filters = parseTraceFilters(await searchParams);
  const data = await demoTraces(filters);
  if (!data) notFound();
  return <TracesView data={data} filters={filters} ctx={{ basePath: "/demo", readOnly: true }} />;
}
