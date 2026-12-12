import { notFound } from "next/navigation";
import { demoOverview } from "@/lib/demo";
import { parseRange } from "@/components/app/primitives";
import { OverviewView } from "@/components/views/overview-view";

export const metadata = { title: "Overview" };

export default async function DemoOverviewPage({ searchParams }: PageProps<"/demo">) {
  const days = parseRange((await searchParams).days as string | undefined);
  const data = await demoOverview(days);
  if (!data) notFound();
  return <OverviewView data={data} ctx={{ basePath: "/demo", readOnly: true }} />;
}
