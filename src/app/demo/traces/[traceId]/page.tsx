import { notFound } from "next/navigation";
import { demoTrace } from "@/lib/demo";
import { TraceView } from "@/components/views/trace-view";

export const metadata = { title: "Trace" };

export default async function DemoTracePage({ params }: PageProps<"/demo/traces/[traceId]">) {
  const { traceId } = await params;
  // Only traces of the demo project; any other id is a 404.
  const t = await demoTrace(traceId);
  if (!t) notFound();
  return <TraceView t={t} ctx={{ basePath: "/demo", readOnly: true }} />;
}
