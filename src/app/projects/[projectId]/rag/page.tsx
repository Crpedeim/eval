import { loadForPage } from "@/lib/page-auth";
import { bundledDatasets } from "@/lib/rag/datasets";
import { retrievalMode } from "@/lib/rag/retrieve";
import { parseRange } from "@/components/app/primitives";
import { Notice } from "@/components/app/notice";
import { AskDialog, RunEvalDialog, UploadDialog } from "@/components/app/rag-dialogs";
import { RagView } from "@/components/views/rag-view";
import { askAction, runEvalAction, uploadDocumentAction } from "./actions";

export const metadata = { title: "RAG" };

export default async function RagPage({ params, searchParams }: PageProps<"/projects/[projectId]/rag">) {
  const { projectId } = await params;
  const sp = (await searchParams) as { days?: string; error?: string; uploaded?: string };
  const data = await loadForPage(`/projects/${projectId}/rag`, (s) => s.rag(projectId, parseRange(sp.days)));
  const datasets = bundledDatasets();

  return (
    <>
      {sp.error && <Notice kind="error">{sp.error}</Notice>}
      {sp.uploaded && <Notice kind="success">Queued {sp.uploaded} for ingestion. The worker chunks and embeds it in the background.</Notice>}
      <RagView
        data={data}
        ctx={{ basePath: `/projects/${projectId}`, readOnly: false }}
        actions={
          <>
            <UploadDialog action={uploadDocumentAction.bind(null, projectId)} />
            <AskDialog action={askAction.bind(null, projectId)} />
            <RunEvalDialog action={runEvalAction.bind(null, projectId)} datasets={datasets} defaultRetrieval={retrievalMode()} />
          </>
        }
      />
    </>
  );
}
