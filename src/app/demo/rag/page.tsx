import { notFound } from "next/navigation";
import { demoRag } from "@/lib/demo";
import { parseRange } from "@/components/app/primitives";
import { RagView } from "@/components/views/rag-view";

export const metadata = { title: "RAG" };

export default async function DemoRagPage({ searchParams }: PageProps<"/demo/rag">) {
  const days = parseRange((await searchParams).days as string | undefined, 90);
  const data = await demoRag(days);
  if (!data) notFound();
  // No upload / ask / run-evaluation in the demo: each costs model calls.
  return <RagView data={data} ctx={{ basePath: "/demo", readOnly: true }} />;
}
