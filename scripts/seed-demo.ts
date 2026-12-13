/**
 * Build the public demo project (shown at /demo when DEMO_PROJECT_ID is set). Idempotent per
 * step; run the steps in order. Trace *contents* are synthetic sample data, tagged
 * metadata.synthetic = true; every evaluation and every RAG answer is produced by the real
 * platform code.
 *
 *   npx tsx scripts/seed-demo.ts setup              org "demo", project "Public demo", evaluators; prints the id
 *   npx tsx scripts/seed-demo.ts backfill           ~30 days of history; assertion results computed by the real
 *                                                   assertion evaluator (no model calls, no queue)
 *   BASE_URL=… npx tsx scripts/seed-demo.ts live     ~30 traces (incl. multi-agent span trees) and the RAG corpus
 *                                                   through the public API, with a temporary API key; the worker
 *                                                   runs the LLM judges and ingests the documents
 *   BASE_URL=… npx tsx scripts/seed-demo.ts rag      after ingestion: 5 questions via /api/v1/rag/query and one
 *                                                   project-docs-v1 eval run (34 questions) for the worker
 *   BASE_URL=… npx tsx scripts/seed-demo.ts rag-app  a sample help-center RAG app: 7 traces with retrieved passages
 *                                                   through the API (some answers deliberately wrong), judged by
 *                                                   the RAG evaluators (groundedness, context relevance, citations)
 *
 * Uses DIRECT_URL / DATABASE_URL from the environment. The `live` and `rag` steps cost Gemini
 * calls (judges, embeddings, answers), `rag-app` 14 judge calls; `setup` and `backfill` cost nothing.
 */
import "dotenv/config";
import { randomUUID } from "crypto";
import { readFileSync, readdirSync } from "fs";
import { join, basename } from "path";
import type { Prisma } from "../src/generated/prisma/client";
import { db } from "../src/lib/db";
import { getBoss } from "../src/lib/queue";
import { generateApiKey, hashApiKey } from "../src/lib/api-key";
import { computeCostUsd } from "../src/lib/pricing";
import { assertionEvaluator } from "../src/lib/evaluators/assertion";
import { FAITHFULNESS_RUBRIC, RELEVANCE_RUBRIC } from "../src/lib/rag/judges";
import { RAG_TRACE_NAME } from "../src/lib/rag/pipeline";
import { createRagEvalRun, RagDataset, ragModelConfig } from "../src/lib/rag/eval";
import { TEMPLATES } from "../src/lib/evaluators/templates";

const ORG_SLUG = "demo";
const PROJECT_NAME = "Public demo";

// ---- deterministic randomness, so a re-seed produces the same history ------------------
let seed = 20261212;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32);
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
const between = (a: number, b: number) => Math.round(a + rand() * (b - a));
const weighted = <T,>(items: [T, number][]) => {
  let r = rand() * items.reduce((s, [, w]) => s + w, 0);
  for (const [v, w] of items) if ((r -= w) <= 0) return v;
  return items[0][0];
};
/** Log-normal-ish latency around a median. */
const latency = (median: number) => Math.round(median * Math.exp((rand() + rand() + rand() - 1.5) * 0.7));

const EVALUATORS = [
  { name: "output-not-empty", type: "assertion" as const, config: { rule: "non_empty" }, traceName: null },
  { name: "under-2000-chars", type: "assertion" as const, config: { rule: "max_length", limit: 2000 }, traceName: null },
  { name: "json-valid", type: "assertion" as const, config: { rule: "json_valid" }, traceName: "extract.json" },
  {
    name: "helpfulness-judge", type: "llm_judge" as const, traceName: "support.reply",
    config: {
      threshold: 0.7,
      rubric:
        "The INPUT is a customer's support message; the OUTPUT is the agent's reply. Score HELPFULNESS: does the reply " +
        "address the customer's actual problem with a correct, specific next step? 1.0 = resolves it or gives the exact " +
        "next step; 0.5 = relevant but vague or incomplete; 0.0 = off-topic, wrong, or only asks them to wait.",
    },
  },
  {
    name: "routing-judge", type: "llm_judge" as const, traceName: "triage.run",
    config: {
      threshold: 0.7,
      rubric:
        "The INPUT is an incoming support ticket; the OUTPUT is the triage decision (team and priority). Score whether the " +
        "team and the priority fit the ticket: 1.0 = both right; 0.5 = one of them wrong; 0.0 = both wrong or no decision.",
    },
  },
  { name: "rag-faithfulness", type: "llm_judge" as const, config: { rubric: FAITHFULNESS_RUBRIC, threshold: 0.7 }, traceName: RAG_TRACE_NAME },
  { name: "rag-answer-relevance", type: "llm_judge" as const, config: { rubric: RELEVANCE_RUBRIC, threshold: 0.7 }, traceName: RAG_TRACE_NAME },
];

async function demoProject() {
  const org = await db.organization.findUnique({ where: { slug: ORG_SLUG } });
  if (!org) throw new Error("run the setup step first");
  return db.project.findFirstOrThrow({ where: { orgId: org.id, name: PROJECT_NAME } });
}

// ---- setup ------------------------------------------------------------------------------
async function setup() {
  const org = await db.organization.upsert({ where: { slug: ORG_SLUG }, update: {}, create: { slug: ORG_SLUG, name: "Demo" } });
  const project =
    (await db.project.findFirst({ where: { orgId: org.id, name: PROJECT_NAME } })) ??
    (await db.project.create({ data: { orgId: org.id, name: PROJECT_NAME } }));
  for (const e of EVALUATORS) {
    const data = { type: e.type, config: e.config, traceName: e.traceName, active: true };
    const existing = await db.evaluator.findFirst({ where: { projectId: project.id, name: e.name } });
    if (existing) await db.evaluator.update({ where: { id: existing.id }, data });
    else await db.evaluator.create({ data: { projectId: project.id, name: e.name, ...data } });
  }
  console.log(`DEMO_PROJECT_ID=${project.id}`);
}

// ---- backfill ---------------------------------------------------------------------------
const SUMMARY_IN = [
  "Summarise this incident report: checkout latency rose from 300 ms to 2.4 s after the 14:02 deploy; rollback at 14:31 restored it.",
  "Summarise the meeting notes: Q3 roadmap agreed; search revamp moves to Q4; two new hires start Monday.",
  "Summarise: the vendor contract renews on 1 March at a 6% higher price unless cancelled 30 days before.",
  "Summarise this changelog: adds SSO via SAML, fixes CSV export encoding, deprecates the v1 webhooks API.",
];
const SUMMARY_OUT = [
  "Checkout latency jumped to 2.4 s after the 14:02 deploy and recovered after the 14:31 rollback.",
  "Q3 roadmap agreed, search revamp pushed to Q4, two hires start Monday.",
  "Contract auto-renews 1 March at +6% unless cancelled by 30 days before.",
  "Adds SAML SSO, fixes CSV export encoding, deprecates v1 webhooks.",
];
const SUPPORT_IN = [
  "I was charged twice for my March invoice.",
  "How do I export my traces as CSV?",
  "My API key stopped working after I rotated it.",
  "Can I change the region my data is stored in?",
];
const SUPPORT_OUT = [
  "Sorry about that. I've refunded the duplicate March charge; it will appear in 5-7 business days.",
  "Open Traces, apply your filters, then use Export → CSV in the top right.",
  "Rotating creates a new key; update your service to the new key and the old one stops working immediately.",
  "Data residency is chosen at project creation; open a ticket and we can migrate an existing project.",
];
const INTENT_IN = ["Where is my order #4471?", "Cancel my subscription", "The app crashes on login", "Do you ship to Canada?"];
const INTENT_OUT = ['{"intent":"order_status"}', '{"intent":"cancel"}', '{"intent":"bug_report"}', '{"intent":"shipping_question"}'];
const EXTRACT_IN = [
  "Invoice INV-2207 from Acme Corp, total $1,240.00, due 2026-12-20.",
  "Order 99812 shipped via UPS, tracking 1Z999AA10123456784.",
];
const EXTRACT_OUT = [
  '{"invoice":"INV-2207","vendor":"Acme Corp","total":1240.0,"due":"2026-12-20"}',
  '{"order":"99812","carrier":"UPS","tracking":"1Z999AA10123456784"}',
];

const MODELS: Record<string, [string, number][]> = {
  summarize: [["gemini-3.8-flash", 6], ["claude-sonnet-4-6", 3], ["gpt-4o", 1]],
  "support.reply": [["gemini-3.8-flash", 5], ["gemini-3.1-pro-preview", 3], ["claude-sonnet-4-6", 2]],
  "classify.intent": [["gemini-3.8-flash", 1]],
  "extract.json": [["gemini-3.8-flash", 3], ["gpt-4o", 1]],
};
const MEDIAN_MS: Record<string, number> = { "gemini-3.8-flash": 900, "gemini-3.1-pro-preview": 2600, "claude-sonnet-4-6": 1800, "gpt-4o": 1400 };

async function backfill() {
  const project = await demoProject();
  const already = await db.trace.count({ where: { projectId: project.id, metadata: { path: ["backfill"], equals: true } } });
  if (already > 0) {
    console.log(`backfill already present (${already} traces); skipping`);
    return;
  }
  const evaluators = await db.evaluator.findMany({ where: { projectId: project.id, type: "assertion" } });
  const now = Date.now();
  const traces: Prisma.TraceCreateManyInput[] = [];
  const runs: { id: string; traceId: string; evaluatorId: string; status: "done"; score: number; passed: boolean; reasoning: string; attempts: number; createdAt: Date; updatedAt: Date }[] = [];

  for (let d = 30; d >= 1; d--) {
    const dayStart = now - d * 86_400_000;
    const weekday = new Date(dayStart).getUTCDay();
    const count = between(28, 46) + (weekday === 0 || weekday === 6 ? -14 : 8) + Math.round((30 - d) * 0.6);
    for (let i = 0; i < count; i++) {
      const name = weighted([["summarize", 35], ["support.reply", 30], ["classify.intent", 20], ["extract.json", 15]]);
      const model = weighted(MODELS[name]);
      const k = between(0, 3);
      let input: string, output: string;
      if (name === "summarize") { input = SUMMARY_IN[k % 4]; output = SUMMARY_OUT[k % 4]; }
      else if (name === "support.reply") { input = SUPPORT_IN[k % 4]; output = SUPPORT_OUT[k % 4]; }
      else if (name === "classify.intent") { input = INTENT_IN[k % 4]; output = INTENT_OUT[k % 4]; }
      else { input = EXTRACT_IN[k % 2]; output = EXTRACT_OUT[k % 2]; }
      // realistic failure modes for the assertions to catch
      const r = rand();
      if (r < 0.035) output = "";
      else if (r < 0.06) output = `${output} ${"Additional context and repeated detail. ".repeat(60)}`;
      else if (name === "extract.json" && r < 0.14) output = output.slice(0, -4); // truncated JSON

      const at = new Date(dayStart + between(0, 86_399_000));
      const promptTokens = between(250, 2400);
      const completionTokens = output ? between(25, 380) : 0;
      const id = randomUUID();
      traces.push({
        id, projectId: project.id, name, model, input, output, promptTokens, completionTokens,
        costUsd: computeCostUsd(model, promptTokens, completionTokens, at), latencyMs: latency(MEDIAN_MS[model]),
        status: "ok", createdAt: at, metadata: { synthetic: true, backfill: true },
      });
      for (const e of evaluators) {
        if (e.traceName && e.traceName !== name) continue;
        const cfg = assertionEvaluator.configSchema.parse(e.config);
        const res = await assertionEvaluator.run({ input, output, model, metadata: null }, cfg);
        const settled = new Date(at.getTime() + between(400, 4000));
        runs.push({ id: randomUUID(), traceId: id, evaluatorId: e.id, status: "done", score: res.score, passed: res.passed, reasoning: res.reasoning, attempts: 1, createdAt: at, updatedAt: settled });
      }
    }
  }
  for (let i = 0; i < traces.length; i += 500) await db.trace.createMany({ data: traces.slice(i, i + 500) });
  for (let i = 0; i < runs.length; i += 1000) await db.evalRun.createMany({ data: runs.slice(i, i + 1000) });
  console.log(`backfilled ${traces.length} traces and ${runs.length} assertion results over 30 days`);
}

// ---- live: through the public API --------------------------------------------------------
type Span = { id?: string; parentId?: string; name: string; kind?: string; status?: "ok" | "error"; model?: string; startedAt?: string; latencyMs: number; promptTokens?: number; completionTokens?: number; metadata?: Record<string, unknown> };

const SUPPORT_LIVE: [string, string][] = [
  ["I was charged twice for my March invoice.", "Sorry about that. I've refunded the duplicate March charge of $49; it will appear on your card in 5-7 business days. Your invoice INV-3110 is unchanged."],
  ["How do I export my traces as CSV?", "Open Traces, filter to the traces you want, then use Export → CSV in the top right. Exports include every column shown in the table."],
  ["My API key stopped working after I rotated it.", "Rotating issues a new key and revokes the old one immediately. Update the Authorization header in your service to the new key; requests with the old key return 401."],
  ["Can I change the region my data is stored in?", "Regions are fixed per project. I've opened migration ticket #5521 for your project; we'll move it to eu-west during a 10-minute window you choose."],
  ["The dashboard shows $0 cost for my traces.", "Cost is computed from the model id and token counts. Your traces use the id 'models/gemini-3.8-flash'; send 'gemini-3.8-flash' and costs will appear for new traces."],
  ["Why are my evaluations still pending?", "Evaluations run in a background worker; they usually settle within seconds. If they stay pending, check that the trace name matches the evaluator's scope."],
  ["Can I add a custom evaluator?", "Yes: assertion evaluators support contains, regex, max_length and json_valid; LLM judges take a rubric and a pass threshold."],
  ["How long do you keep traces?", "Traces are kept for 90 days on the free plan and 1 year on Team. Older traces are deleted nightly."],
  ["Is there a rate limit on the ingestion API?", "Yes, 600 requests per minute per key. Responses include Retry-After when you exceed it; batch spans into one trace to stay well under."],
  ["Do you support SSO?", "SAML SSO is available on the Team plan. Send us your IdP metadata URL and we'll enable it within one business day."],
  ["I need an invoice with our VAT number.", "Thanks for reaching out! We'll get back to you soon."], // deliberately unhelpful
  ["Your API returns 422 for my trace.", "Please try again later."], // deliberately unhelpful
  ["How do I delete a project?", "Open the project, go to Settings, and choose Delete project. This removes its traces, keys and documents permanently."],
  ["Can multiple people share a project?", "Projects belong to an organization; invite teammates to the organization and they get access to all its projects."],
];

const TICKETS: [string, string, string, number][] = [
  // ticket, team, priority, deliberately wrong?
  ["Customer: I was charged twice for my March invoice.", "billing", "high", 0],
  ["Customer: the export button does nothing in Safari.", "engineering", "medium", 0],
  ["Customer: please delete all my personal data (GDPR).", "privacy", "high", 0],
  ["Customer: how do I add a teammate?", "support", "low", 0],
  ["Customer: production API returning 500s for 20 minutes!", "engineering", "urgent", 0],
  ["Customer: can I get a discount for a nonprofit?", "sales", "low", 0],
  ["Customer: someone logged into my account from another country.", "support", "low", 1], // should be security / urgent
  ["Customer: invoice shows the wrong company name.", "engineering", "high", 1], // should be billing / medium
];

function triageTrace(ticket: string, team: string, priority: string, t0: number) {
  const iso = (ms: number) => new Date(t0 + ms).toISOString();
  const plan = between(900, 2200), classify = between(500, 1200), search = between(150, 500), kbErr = rand() < 0.25;
  const total = 60 + plan + 40 + classify + search + 200;
  const spans: Span[] = [
    { id: "root", name: "orchestrator", kind: "agent", startedAt: iso(0), latencyMs: total },
    { id: "plan", parentId: "root", name: "planner", kind: "llm", model: "gemini-3.1-pro-preview", startedAt: iso(50), latencyMs: plan, promptTokens: between(1800, 3200), completionTokens: between(120, 320) },
    { id: "classify", parentId: "root", name: "classifier", kind: "agent", startedAt: iso(plan + 100), latencyMs: classify + search + 80 },
    { id: "classify.llm", parentId: "classify", name: "classify", kind: "llm", model: "gemini-3.8-flash", startedAt: iso(plan + 110), latencyMs: classify, promptTokens: between(700, 1400), completionTokens: between(40, 110) },
    { parentId: "classify", name: "kb_search", kind: "tool", status: kbErr ? "error" : "ok", startedAt: iso(plan + classify + 150), latencyMs: search, ...(kbErr ? { metadata: { error: "timeout after 500 ms" } } : {}) },
  ];
  return {
    name: "triage.run", input: ticket, output: `Route to ${team} (priority ${priority}).`, model: "gemini-3.1-pro-preview",
    latencyMs: total, promptTokens: spans.reduce((a, s) => a + (s.promptTokens ?? 0), 0),
    completionTokens: spans.reduce((a, s) => a + (s.completionTokens ?? 0), 0),
    metadata: { synthetic: true, app: "triage-sample" }, spans,
  };
}

async function withTempKey<T>(projectId: string, fn: (key: string) => Promise<T>) {
  const { raw, hashedKey, prefix } = generateApiKey();
  const k = await db.apiKey.create({ data: { projectId, hashedKey, prefix, name: "seed-demo (temporary)" } });
  try {
    return await fn(raw);
  } finally {
    await db.apiKey.delete({ where: { id: k.id } });
    if (await db.apiKey.findUnique({ where: { hashedKey: hashApiKey(raw) } })) throw new Error("temporary key not deleted");
  }
}

async function post(base: string, key: string, path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function live() {
  const base = process.env.BASE_URL;
  if (!base) throw new Error("set BASE_URL to the web app (e.g. the live URL)");
  const project = await demoProject();
  const done = await db.trace.count({ where: { projectId: project.id, metadata: { path: ["live"], equals: true } } });
  if (done > 0) {
    console.log(`live traces already present (${done}); skipping`);
    return;
  }
  await withTempKey(project.id, async (key) => {
    let n = 0;
    for (const [q, a] of SUPPORT_LIVE) {
      const model = pick(["gemini-3.8-flash", "gemini-3.1-pro-preview"]);
      const p = between(400, 1300), c = between(40, 120);
      await post(base, key, "/api/v1/traces", {
        name: "support.reply", input: q, output: a, model, promptTokens: p, completionTokens: c,
        latencyMs: latency(MEDIAN_MS[model]), metadata: { synthetic: true, live: true, app: "support-sample" },
      });
      n++;
    }
    for (const [ticket, team, priority] of TICKETS) {
      const t = triageTrace(ticket, team, priority, Date.now() - between(5_000, 60_000));
      await post(base, key, "/api/v1/traces", { ...t, metadata: { ...t.metadata, live: true } });
      n++;
    }
    for (const [i, input] of EXTRACT_IN.entries()) {
      for (const bad of [false, true]) {
        await post(base, key, "/api/v1/traces", {
          name: "extract.json", input, output: bad ? EXTRACT_OUT[i].slice(0, -7) : EXTRACT_OUT[i], model: "gemini-3.8-flash",
          promptTokens: between(200, 400), completionTokens: between(30, 60), latencyMs: latency(700),
          metadata: { synthetic: true, live: true, app: "extract-sample" },
        });
        n++;
      }
    }
    console.log(`sent ${n} traces through POST /api/v1/traces`);

    const corpus = join("datasets", "rag", "corpus");
    for (const file of readdirSync(corpus).filter((f) => /\.(md|csv|pdf)$/.test(f))) {
      const form = new FormData();
      form.set("file", new Blob([readFileSync(join(corpus, file))]), basename(file));
      const res = await fetch(`${base}/api/v1/documents`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form });
      console.log(`POST /api/v1/documents ${file} -> ${res.status}`);
    }
  });
  console.log("the worker now judges the traces and ingests the documents; run the rag step once documents are ready");
}

// ---- rag ----------------------------------------------------------------------------------
async function rag() {
  const base = process.env.BASE_URL;
  if (!base) throw new Error("set BASE_URL");
  const project = await demoProject();
  const docs = await db.document.findMany({ where: { projectId: project.id }, select: { name: true, status: true } });
  if (docs.length === 0 || docs.some((d) => d.status !== "ready")) {
    throw new Error(`documents not ready yet: ${docs.map((d) => `${d.name}=${d.status}`).join(", ") || "none"}`);
  }
  if (await db.ragEvalRun.count({ where: { projectId: project.id } })) {
    console.log("an eval run already exists; skipping");
    return;
  }
  await withTempKey(project.id, async (key) => {
    for (const question of [
      "Why does the worker use batchSize 1?",
      "How does the platform avoid losing evaluation jobs if the server crashes mid-request?",
      "What happens when an evaluation exhausts its retries?",
      "How is the cost of a trace computed?",
      "Which file classifies errors as transient or permanent?",
    ]) {
      const r = await post(base, key, "/api/v1/rag/query", { question, k: 5 });
      console.log(`rag/query: ${question.slice(0, 50)}… -> ${r.latencyMs} ms, ${r.citations.length} citations`);
    }
  });
  if (process.env.SKIP_EVAL_RUN === "1") {
    console.log("SKIP_EVAL_RUN=1: not starting the eval run");
    return;
  }
  const dataset = RagDataset.parse(JSON.parse(readFileSync("datasets/rag/questions.json", "utf8")));
  await getBoss();
  const { runId, items } = await createRagEvalRun(project.id, dataset, { k: 5, config: { ...ragModelConfig("vector"), via: "seed-demo" } });
  console.log(`eval run ${runId}: ${items} questions queued for the worker`);
}

// ---- rag-app: a sample RAG app of the kind a user would trace --------------------------------
// A help center for a fictional note-taking app. Each case is one request: the passages its
// retriever returned (in prompt order) and the answer its model gave. Some answers are wrong on
// purpose, so the RAG evaluators have something to catch.
const KB = {
  refunds: { source: "billing/refunds.md", content: "Refunds for annual plans are issued within 5 business days of the request. Monthly plans are not refunded; cancelling stops the next renewal." },
  invoices: { source: "billing/invoices.md", content: "Invoices are emailed to the account owner on the 1st of each month and can be downloaded as PDF under Settings → Billing." },
  support: { source: "help/contact.md", content: "Support is available by email at the help desk, Monday to Friday, 9:00–18:00 CET. There is no phone support." },
  sso: { source: "security/sso.md", content: "SAML single sign-on is available on the Business plan. Admins configure it under Settings → Security → SSO." },
  export: { source: "data/export.md", content: "Notes can be exported as Markdown or PDF. Workspace admins can export the whole workspace as a ZIP from Settings → Data." },
  offline: { source: "apps/offline.md", content: "The desktop and mobile apps keep recently opened notes available offline and sync changes when the device reconnects." },
  plans: { source: "billing/plans.md", content: "The Free plan includes 3 notebooks. Pro adds unlimited notebooks and version history. Business adds SSO and admin controls." },
};
type Doc = { source: string; content: string };
const RAG_APP: { q: string; docs: Doc[]; a: string; why: string }[] = [
  { q: "How long do refunds take for an annual plan?", docs: [KB.refunds, KB.invoices, KB.plans], a: "Refunds for annual plans are issued within 5 business days of your request [1].", why: "correct, cited" },
  { q: "Which plan do I need for SSO, and where do I set it up?", docs: [KB.sso, KB.plans], a: "SAML SSO is on the Business plan [1][2]. An admin sets it up under Settings → Security → SSO [1].", why: "correct, two passages" },
  { q: "Can I call support by phone?", docs: [KB.support, KB.invoices], a: "Yes, phone support is available 24/7, and you can also email the help desk [1].", why: "hallucination: contradicts the passage" },
  { q: "How do I export my whole workspace?", docs: [KB.invoices, KB.refunds, KB.plans], a: "The help center articles I found don't explain how to export a workspace.", why: "retrieval missed: off-topic passages, honest answer" },
  { q: "Do my notes work offline?", docs: [KB.offline, KB.export], a: "Yes: the desktop and mobile apps keep recently opened notes offline and sync when you reconnect [3].", why: "cites a passage that wasn't retrieved" },
  { q: "Where can I download my invoices?", docs: [KB.invoices, KB.refunds], a: "Invoices are emailed on the 1st of each month and can be downloaded as PDF under Settings → Billing [1].", why: "correct, cited" },
  { q: "What does the Pro plan add?", docs: [KB.plans, KB.sso], a: "Pro adds unlimited notebooks, version history and priority phone support [1].", why: "partly unsupported: adds phone support" },
];
const RAG_APP_EVALUATORS = ["rag-groundedness", "rag-context-relevance", "rag-citations"];

async function ragApp() {
  const base = process.env.BASE_URL;
  if (!base) throw new Error("set BASE_URL to the web app (e.g. the live URL)");
  const project = await demoProject();
  for (const name of RAG_APP_EVALUATORS) {
    const t = TEMPLATES.find((x) => x.name === name)!;
    const data = { type: t.type, config: t.config as Prisma.InputJsonValue, traceName: null, active: true };
    const existing = await db.evaluator.findFirst({ where: { projectId: project.id, name } });
    if (existing) await db.evaluator.update({ where: { id: existing.id }, data });
    else await db.evaluator.create({ data: { projectId: project.id, name, ...data } });
  }
  const done = await db.trace.count({ where: { projectId: project.id, metadata: { path: ["ragApp"], equals: true } } });
  if (done > 0) {
    console.log(`rag-app traces already present (${done}); skipping`);
    return;
  }
  await withTempKey(project.id, async (key) => {
    for (const c of RAG_APP) {
      const searchMs = latency(140), genMs = latency(1100);
      const prompt = between(380, 620), completion = between(30, 70);
      const r = await post(base, key, "/api/v1/traces", {
        name: "helpcenter.answer", input: c.q, output: c.a, model: "gemini-3.8-flash",
        latencyMs: searchMs + genMs,
        metadata: { synthetic: true, ragApp: true, app: "helpcenter-sample", question: c.q, scenario: c.why },
        spans: [
          {
            name: "search", kind: "retrieval", model: "gemini-embedding-001", latencyMs: searchMs,
            promptTokens: Math.ceil(c.q.length / 4),
            metadata: { documents: c.docs.map((d, i) => ({ ...d, id: `kb-${i + 1}`, score: Math.round((0.86 - i * 0.12) * 100) / 100 })) },
          },
          { name: "answer", kind: "llm", model: "gemini-3.8-flash", latencyMs: genMs, promptTokens: prompt, completionTokens: completion },
        ],
      });
      console.log(`${c.why.padEnd(44)} -> ${r.id}, ${r.evalsQueued} evaluations queued`);
    }
  });
}

const step = process.argv[2];
const steps: Record<string, () => Promise<void>> = { setup, backfill, live, rag, "rag-app": ragApp };
if (!steps[step]) {
  console.error(`usage: seed-demo.ts ${Object.keys(steps).join(" | ")}`);
  process.exit(1);
}
steps[step]()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(async () => {
    if (step === "rag") await (await getBoss()).stop({ graceful: false });
    await db.$disconnect();
    process.exit();
  });
