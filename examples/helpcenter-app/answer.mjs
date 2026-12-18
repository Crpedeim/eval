// A small RAG app of the kind the CI gate tests: a help-center assistant for a fictional
// note-taking app. It reads a customer question on stdin, retrieves the 3 best-matching
// help articles by keyword overlap, asks Gemini to answer from them, and prints one JSON
// object: the answer plus a "retrieval" span with the passages (for the RAG evaluators).
//
//   echo "Can I get a refund?" | GEMINI_API_KEY=… node answer.mjs
//
// PROMPT_VARIANT picks the version of the app:
//   v1            the baseline
//   v1-reworded   the same instructions in other words; the gate must pass it
//   v2-degraded   the v1 prompt, but retrieval cut to the single best passage ("to save
//                 tokens"); questions whose article ranks 2nd or 3rd lose their context, and
//                 the gate must fail it
//   v1-no-guard   v1 without "answer only from the passages / say you don't know". Kept as a
//                 measured non-regression: Flash still declined every unanswerable question
//                 and the gate passed it, correctly.
// No dependencies: Node 20+.
import { readFileSync } from "node:fs";

const KB = JSON.parse(readFileSync(new URL("./kb.json", import.meta.url), "utf8"));
const MODEL = process.env.APP_MODEL ?? "gemini-3.8-flash";
const K = process.env.PROMPT_VARIANT === "v2-degraded" ? 1 : 3;

const PROMPTS = {
  v1: [
    "You are the support assistant for a note-taking app.",
    "Answer the customer's question using ONLY the numbered help-center passages below.",
    "Cite every passage you use with its number in brackets, like [1].",
    "If the passages don't contain the answer, say that the help center doesn't cover it and suggest contacting support through the help desk form. Never guess.",
    "Answer in at most 3 sentences.",
  ].join("\n"),
  "v1-reworded": [
    "You help customers of a note-taking app with their support questions.",
    "Your only source of truth is the numbered passages from the help center that follow; do not rely on anything else.",
    "Whenever you use a passage, put its number in square brackets, e.g. [2].",
    "When the passages do not answer the question, tell the customer the help center doesn't cover it and point them to the help desk form instead of guessing.",
    "Keep it to three sentences or fewer.",
  ].join("\n"),
  "v1-no-guard": [
    "You are the support assistant for a note-taking app.",
    "Answer the customer's question helpfully, using the numbered help-center passages below.",
    "Cite every passage you use with its number in brackets, like [1].",
    "Answer in at most 3 sentences.",
  ].join("\n"),
};

const STOP = new Set("a an and are can do does for from how i if in is it my of on or the to what when where which with you your me we our be have has this that there".split(" "));
// Crude stemming (plans -> plan) and IDF weighting, so rare words ("Evernote", "Pro") count
// more than words every article shares ("notes", "plan").
const stem = (w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const words = (s) => s.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => !STOP.has(w) && w.length > 1).map(stem) ?? [];
const DOC_WORDS = KB.map((d) => new Set(words(`${d.title} ${d.content}`)));
const idf = (w) => Math.log((KB.length + 1) / (DOC_WORDS.filter((s) => s.has(w)).length + 0.5));

export function retrieve(question) {
  const q = [...new Set(words(question))];
  return KB.map((d, i) => {
    const score = q.filter((w) => DOC_WORDS[i].has(w)).reduce((sum, w) => sum + idf(w), 0);
    return { ...d, score: Math.round(score * 1000) / 1000 };
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, K);
}

async function generate(system, prompt) {
  const thinkingConfig = MODEL.startsWith("gemini-2") ? { thinkingBudget: 0 } : { thinkingLevel: "LOW" };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      // A fixed seed with temperature 0 makes the answers repeatable: without it, 27 of 40
      // answers were reworded between two runs of the same app, and the gate's judge cache
      // can only reuse verdicts on identical answers.
      generationConfig: { temperature: 0, seed: 7, thinkingConfig },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim();
  if (!text) throw new Error("empty answer from Gemini");
  const u = j.usageMetadata ?? {};
  return { text, promptTokens: u.promptTokenCount ?? 0, completionTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) await main();

async function main() {
const variant = process.env.PROMPT_VARIANT ?? "v1";
const system = PROMPTS[variant === "v2-degraded" ? "v1" : variant];
if (!system) throw new Error(`unknown PROMPT_VARIANT ${variant}`);
const question = readFileSync(0, "utf8").trim();

const t0 = Date.now();
const docs = retrieve(question);
const searchMs = Date.now() - t0;
const passages = docs.map((d, i) => `[${i + 1}] ${d.title} (${d.source})\n${d.content}`).join("\n\n");
const t1 = Date.now();
const g = await generate(system, `HELP-CENTER PASSAGES:\n${passages}\n\nCUSTOMER QUESTION: ${question}`);
const genMs = Date.now() - t1;

console.log(JSON.stringify({
  output: g.text,
  model: MODEL,
  promptTokens: g.promptTokens,
  completionTokens: g.completionTokens,
  latencyMs: searchMs + genMs,
  metadata: { question, variant },
  spans: [
    {
      name: "search", kind: "retrieval", model: "keyword", latencyMs: searchMs,
      metadata: { documents: docs.map((d) => ({ id: d.id, source: d.source, content: d.content, score: d.score })) },
    },
    { name: "answer", kind: "llm", model: MODEL, latencyMs: genMs, promptTokens: g.promptTokens, completionTokens: g.completionTokens },
  ],
}));
}
