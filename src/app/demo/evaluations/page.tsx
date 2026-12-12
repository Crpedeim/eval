import { notFound } from "next/navigation";
import { demoEvaluations } from "@/lib/demo";
import { parseRange } from "@/components/app/primitives";
import { EvaluationsView } from "@/components/views/evaluations-view";

export const metadata = { title: "Evaluations" };

export default async function DemoEvaluationsPage({ searchParams }: PageProps<"/demo/evaluations">) {
  const days = parseRange((await searchParams).days as string | undefined);
  const data = await demoEvaluations(days);
  if (!data) notFound();
  return <EvaluationsView data={data} ctx={{ basePath: "/demo", readOnly: true }} />;
}
