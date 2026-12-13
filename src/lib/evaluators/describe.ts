/** Short labels for an evaluator, from its type and config (for cards and badges). */
export function describeEvaluator(type: string, config: unknown): { kind: string; model: string | null } {
  const c = (config ?? {}) as { model?: string; inputs?: string; mode?: string; rule?: string };
  if (type !== "llm_judge") {
    return { kind: c.rule === "citations_valid" ? "RAG · citations" : `assertion · ${c.rule ?? "rule"}`, model: null };
  }
  const kind = c.mode === "context_relevance" ? "RAG · context relevance" : c.inputs === "rag" ? "RAG judge" : "LLM judge";
  return { kind, model: c.model === "pro" ? "Pro" : "Flash" };
}
