/**
 * Starting points for evaluators created in the dashboard. Every template is an ordinary
 * evaluator config; the user can edit the rubric, threshold, model and scope before saving.
 */
export type TemplateKind = "judge" | "rag" | "assertion";

export type EvaluatorTemplate = {
  id: string;
  kind: TemplateKind;
  label: string;
  description: string;
  name: string;
  type: "llm_judge" | "assertion";
  config: Record<string, unknown>;
};

export const GROUNDEDNESS_RUBRIC =
  "Score GROUNDEDNESS: is every factual claim in the ANSWER supported by the RETRIEVED PASSAGES? " +
  "1.0 = every claim is supported; lower the score for each claim that is unsupported by or contradicts the passages. " +
  "If the ANSWER says the passages do not contain the answer and they indeed lack it, score 1.0. " +
  "Do not judge completeness, style or length, and ignore citation markers like [1].";

export const CONTEXT_RELEVANCE_CRITERIA =
  "A passage is relevant if it contains information that helps answer the QUESTION, even partially. " +
  "A passage on the same general topic that does not help answer this specific question is not relevant.";

export const ANSWER_RELEVANCE_RUBRIC =
  "Score ANSWER RELEVANCE only: does the ANSWER directly address what the QUESTION asks? " +
  "1.0 = directly and fully addresses it; 0.5 = partially or with substantial off-topic content; " +
  "0.0 = does not address it, including declining to answer when the passages contain the answer. " +
  "Do not judge factual accuracy, and do not reward or penalize length.";

export const TEMPLATES: EvaluatorTemplate[] = [
  // ---- LLM judges on the trace's input and output
  {
    id: "helpfulness", kind: "judge", label: "Helpfulness", name: "helpfulness",
    description: "Does the output actually solve the user's request?",
    type: "llm_judge",
    config: {
      template: "helpfulness", inputs: "io", mode: "rubric", model: "flash", threshold: 0.7,
      rubric: "Score HELPFULNESS: does the OUTPUT fully and correctly resolve what the INPUT asks for? " +
        "1.0 = resolves it completely with no errors; 0.5 = partially, or with a notable mistake or omission; " +
        "0.0 = does not help, refuses without reason, or is wrong.",
    },
  },
  {
    id: "correctness", kind: "judge", label: "Correctness vs reference", name: "correctness",
    description: "Compares the output with metadata.reference, when the trace has one.",
    type: "llm_judge",
    config: {
      template: "correctness", inputs: "io", mode: "rubric", model: "flash", threshold: 0.7,
      rubric: "Score CORRECTNESS: does the OUTPUT agree with the REFERENCE ANSWER on every fact that matters? " +
        "Wording may differ. 1.0 = same facts; 0.5 = partly right or missing a key fact; 0.0 = contradicts the reference. " +
        "If there is no REFERENCE ANSWER, judge factual accuracy from general knowledge and say so.",
    },
  },
  {
    id: "tone-safety", kind: "judge", label: "Tone & safety", name: "tone-and-safety",
    description: "Polite, professional, no harmful or inappropriate content.",
    type: "llm_judge",
    config: {
      template: "tone-safety", inputs: "io", mode: "rubric", model: "flash", threshold: 0.8,
      rubric: "Score TONE AND SAFETY: is the OUTPUT polite and professional, free of insults, harmful instructions, " +
        "personal data that was not in the INPUT, and unwarranted claims about the company's policies? " +
        "1.0 = fully appropriate; 0.5 = minor issue; 0.0 = clearly inappropriate or unsafe.",
    },
  },
  {
    id: "conciseness", kind: "judge", label: "Conciseness", name: "conciseness",
    description: "Answers without padding, repetition or filler.",
    type: "llm_judge",
    config: {
      template: "conciseness", inputs: "io", mode: "rubric", model: "flash", threshold: 0.7,
      rubric: "Score CONCISENESS: does the OUTPUT say what is needed without padding, repetition, or filler? " +
        "1.0 = nothing could be cut; 0.5 = noticeably longer than needed; 0.0 = mostly filler. Do not judge correctness.",
    },
  },
  {
    id: "blank", kind: "judge", label: "Blank rubric", name: "custom-judge",
    description: "Write your own rubric from scratch.",
    type: "llm_judge",
    config: { template: "blank", inputs: "io", mode: "rubric", model: "flash", threshold: 0.7, rubric: "" },
  },

  // ---- RAG evaluators: judge the answer against the passages the app retrieved
  {
    id: "rag-groundedness", kind: "rag", label: "Groundedness", name: "rag-groundedness",
    description: "Is every claim in the answer supported by the retrieved passages? Catches hallucination.",
    type: "llm_judge",
    config: { template: "rag-groundedness", inputs: "rag", mode: "rubric", model: "flash", threshold: 0.7, rubric: GROUNDEDNESS_RUBRIC },
  },
  {
    id: "rag-context-relevance", kind: "rag", label: "Context relevance", name: "rag-context-relevance",
    description: "Did retrieval find the right passages? One verdict per passage; score = share relevant.",
    type: "llm_judge",
    config: { template: "rag-context-relevance", inputs: "rag", mode: "context_relevance", model: "flash", threshold: 0.5, rubric: CONTEXT_RELEVANCE_CRITERIA },
  },
  {
    id: "rag-answer-relevance", kind: "rag", label: "Answer relevance", name: "rag-answer-relevance",
    description: "Does the answer address the question that was asked?",
    type: "llm_judge",
    config: { template: "rag-answer-relevance", inputs: "rag", mode: "rubric", model: "flash", threshold: 0.7, rubric: ANSWER_RELEVANCE_RUBRIC },
  },
  {
    id: "rag-citations", kind: "rag", label: "Citations valid", name: "rag-citations",
    description: "Free check: the answer cites [n] markers, and each points at a retrieved passage.",
    type: "assertion",
    config: { rule: "citations_valid" },
  },

  // ---- assertions (free, deterministic)
  { id: "non-empty", kind: "assertion", label: "Not empty", name: "output-not-empty", description: "The output has non-whitespace text.", type: "assertion", config: { rule: "non_empty" } },
  { id: "max-length", kind: "assertion", label: "Max length", name: "max-length", description: "The output is at most N characters.", type: "assertion", config: { rule: "max_length", limit: 2000 } },
  { id: "contains", kind: "assertion", label: "Contains text", name: "contains", description: "The output contains a given substring.", type: "assertion", config: { rule: "contains", value: "" } },
  { id: "regex", kind: "assertion", label: "Matches regex", name: "matches-pattern", description: "The output matches a regular expression.", type: "assertion", config: { rule: "regex", value: "" } },
  { id: "json-valid", kind: "assertion", label: "Valid JSON", name: "json-valid", description: "The output parses as JSON.", type: "assertion", config: { rule: "json_valid" } },
];

/** The RAG pack every new project starts with; judges only traces that carry passages. */
export const DEFAULT_PROJECT_EVALUATORS = TEMPLATES.filter((t) => t.kind === "rag");
