import { auth } from "@/auth";
import { db } from "./db";
import type { Prisma } from "@/generated/prisma/client";
import { timeSeries, evalSummary, latencyStats, retryHealth } from "./metrics";
import { getBoss } from "./queue";
import { createDocumentAndEnqueue, type DocumentUpload } from "./rag/documents";
import { createRagEvalRun, ragModelConfig, type RagDataset } from "./rag/eval";
import type { RetrievalMode } from "./rag/retrieve";
import { answerQuestion } from "./rag/pipeline";
import { DEFAULT_PROJECT_EVALUATORS } from "./evaluators/templates";
import { generateApiKey } from "./api-key";
import * as admin from "./evaluator-admin";
import { judgeUsageToday } from "./judge-usage";
import {
  projectCards, projectOverview, projectTraces, traceDetail, evaluationsOverview, ragOverview, ragEvalRunReport,
  type TraceFilters,
} from "./project-data";

export class UnauthorizedError extends Error {}
export class ForbiddenError extends Error {}
export class EvalInProgressError extends Error {}

export class TenantScope {
  constructor(
    readonly userId: string,
    readonly orgIds: string[]
  ) {}

  /** Throws unless the project belongs to an org this user is a member of. */
  async assertProject(projectId: string) {
    const project = await db.project.findFirst({
      where: { id: projectId, orgId: { in: this.orgIds } },
    });
    if (!project) throw new ForbiddenError(`project ${projectId} not accessible`);
    return project;
  }

  projects() {
    return db.project.findMany({
      where: { orgId: { in: this.orgIds } },
      orderBy: { createdAt: "desc" },
    });
  }

  // ---- read models for the pages (src/lib/project-data.ts), behind the tenancy gate --------

  async projectCards() {
    return projectCards(await this.projects());
  }

  async overview(projectId: string, days: number) {
    await this.assertProject(projectId);
    return projectOverview(projectId, { days });
  }

  async tracesPage(projectId: string, filters: TraceFilters) {
    await this.assertProject(projectId);
    return projectTraces(projectId, filters);
  }

  /** A trace, only if it belongs to this project (and the project to this user). */
  async traceInProject(projectId: string, traceId: string) {
    await this.assertProject(projectId);
    const t = await traceDetail(projectId, traceId);
    if (!t) throw new ForbiddenError(`trace ${traceId} not in project ${projectId}`);
    return t;
  }

  async evaluations(projectId: string, days: number) {
    await this.assertProject(projectId);
    return evaluationsOverview(projectId, { days });
  }

  async rag(projectId: string, days: number) {
    await this.assertProject(projectId);
    return ragOverview(projectId, { days });
  }

  async ragRun(projectId: string, runId: string) {
    await this.assertProject(projectId);
    const r = await ragEvalRunReport(projectId, runId);
    if (!r) throw new ForbiddenError(`rag eval run ${runId} not in project ${projectId}`);
    return r;
  }

  /**
   * Self-serve: a user with no organization gets a personal one (as owner) on their first
   * project. New projects start with the RAG evaluators (groundedness, context relevance,
   * answer relevance, citations); they run only on traces that carry retrieved passages.
   */
  async createProject(name: string) {
    return db.$transaction(async (tx) => {
      let orgId = this.orgIds[0];
      if (!orgId) {
        const org = await tx.organization.create({ data: { name: "Personal", slug: `user-${this.userId}` } });
        await tx.membership.create({ data: { userId: this.userId, orgId: org.id, role: "owner" } });
        orgId = org.id;
      }
      const project = await tx.project.create({ data: { orgId, name } });
      await tx.evaluator.createMany({
        data: DEFAULT_PROJECT_EVALUATORS.map((t) => ({
          projectId: project.id, name: t.name, type: t.type, config: t.config as Prisma.InputJsonValue, active: true,
        })),
      });
      return project;
    });
  }

  // ---- evaluators managed from the dashboard (src/lib/evaluator-admin.ts) -----------------

  async createEvaluator(projectId: string, input: unknown, opts: { backfill?: boolean } = {}) {
    await this.assertProject(projectId);
    return admin.createEvaluator(projectId, input, opts);
  }

  async updateEvaluator(projectId: string, evaluatorId: string, input: unknown) {
    await this.assertProject(projectId);
    return admin.updateEvaluator(projectId, evaluatorId, input);
  }

  async setEvaluatorActive(projectId: string, evaluatorId: string, active: boolean) {
    await this.assertProject(projectId);
    return admin.setEvaluatorActive(projectId, evaluatorId, active);
  }

  async deleteEvaluator(projectId: string, evaluatorId: string) {
    await this.assertProject(projectId);
    return admin.deleteEvaluator(projectId, evaluatorId);
  }

  async testEvaluator(projectId: string, input: unknown, traceId: string) {
    await this.assertProject(projectId);
    return admin.testEvaluator(projectId, input, traceId);
  }

  async testTraceChoices(projectId: string) {
    await this.assertProject(projectId);
    return admin.testTraceChoices(projectId);
  }

  async judgeUsage(projectId: string) {
    await this.assertProject(projectId);
    return judgeUsageToday(projectId);
  }

  async apiKeys(projectId: string) {
    await this.assertProject(projectId);
    return db.apiKey.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      select: { id: true, prefix: true, name: true, createdAt: true, lastUsedAt: true },
    });
  }

  /** Returns the raw key; only its hash is stored, so this is the one time it exists. */
  async createApiKey(projectId: string, name: string) {
    await this.assertProject(projectId);
    const { raw, hashedKey, prefix } = generateApiKey();
    await db.apiKey.create({ data: { projectId, hashedKey, prefix, name: name || null } });
    return raw;
  }

  async metrics(projectId: string, days = 14) {
    await this.assertProject(projectId);   // ← the tenancy gate for all raw SQL

    const [series, evals, latency, retries] = await Promise.all([
      timeSeries(projectId, days),
      evalSummary(projectId, days),
      latencyStats(projectId, days),
      retryHealth(projectId, days),
    ]);

    return { series, evals, latency, retries };
  }

  async createDocument(projectId: string, upload: DocumentUpload) {
    await this.assertProject(projectId);
    await getBoss();
    return db.$transaction((tx) => createDocumentAndEnqueue(tx, projectId, upload));
  }

  /**
   * Start a RAG eval run from the UI. Refuses while another run in this project still has
   * unsettled questions, so a double click can't double the model spend.
   */
  async startRagEval(projectId: string, dataset: RagDataset, k: number, retrieval?: RetrievalMode) {
    await this.assertProject(projectId);
    const inFlight = await db.ragEvalItem.count({
      where: { run: { projectId }, status: { in: ["queued", "running"] } },
    });
    if (inFlight > 0) throw new EvalInProgressError(`${inFlight} questions from an earlier run are still running`);
    return createRagEvalRun(projectId, dataset, {
      k,
      config: { ...ragModelConfig(retrieval), startedBy: this.userId, via: "ui" },
    });
  }

  async askRag(projectId: string, question: string, k?: number) {
    await this.assertProject(projectId);
    return answerQuestion(projectId, question, { k, metadata: { via: "ui", userId: this.userId } });
  }
}

export async function getScope(): Promise<TenantScope> {
  const session = await auth();
  if (!session?.user?.id) throw new UnauthorizedError();

  const memberships = await db.membership.findMany({
    where: { userId: session.user.id },
    select: { orgId: true },
  });

  return new TenantScope(session.user.id, memberships.map((m) => m.orgId));
}
