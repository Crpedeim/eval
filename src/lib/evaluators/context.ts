import { RetrievedDocument, MAX_PASSAGES } from "../trace-input";

/** The judge sees at most this many characters of each passage. */
export const MAX_PASSAGE_CHARS = 8000;

export type Passage = { content: string; source?: string };

/** What a RAG evaluator needs: the user's question and the passages the app retrieved. */
export type RagContext = { question: string; passages: Passage[] };

type TraceLike = { input: string; metadata: unknown };
type SpanLike = { kind: string | null; metadata: unknown };

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const clip = (s: string) => (s.length > MAX_PASSAGE_CHARS ? `${s.slice(0, MAX_PASSAGE_CHARS)}…` : s);

/**
 * Retrieved passages of a trace, in this order of preference:
 * 1. `metadata.documents` of its spans with `kind: "retrieval"` (in span order);
 * 2. the trace's `metadata.contexts` (an array of strings).
 * The question is the trace's `metadata.question`, else its `input`.
 * Returns null when the trace has no passages: RAG evaluators then skip it.
 */
export function ragContext(trace: TraceLike, spans: SpanLike[]): RagContext | null {
  const passages: Passage[] = [];
  for (const s of spans) {
    if (s.kind !== "retrieval") continue;
    const docs = asRecord(s.metadata)?.documents;
    if (!Array.isArray(docs)) continue;
    for (const d of docs) {
      const doc = RetrievedDocument.safeParse(d);
      if (doc.success) passages.push({ content: clip(doc.data.content), source: doc.data.source });
    }
  }
  const meta = asRecord(trace.metadata);
  if (passages.length === 0 && Array.isArray(meta?.contexts)) {
    for (const c of meta.contexts) if (typeof c === "string" && c.trim()) passages.push({ content: clip(c) });
  }
  if (passages.length === 0) return null;

  const q = meta?.question;
  const question = typeof q === "string" && q.trim() ? q : trace.input;
  return { question, passages: passages.slice(0, MAX_PASSAGES) };
}

/** Passages numbered [1]..[n] the way the RAG prompt shows them to the judge. */
export function formatPassages(passages: Passage[]): string {
  return passages
    .map((p, i) => `[${i + 1}]${p.source ? ` (${p.source})` : ""}\n${p.content}`)
    .join("\n\n");
}
