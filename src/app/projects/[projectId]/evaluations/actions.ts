"use server";

import { revalidatePath } from "next/cache";
import { getScope, UnauthorizedError, ForbiddenError } from "@/lib/tenancy";
import { EvaluatorInputError, type TestOutcome } from "@/lib/evaluator-admin";
import { log } from "@/lib/logger";

/** What the dialog submits; validated server-side with the evaluator type's own schema. */
export type EvaluatorPayload = {
  name: string;
  type: "llm_judge" | "assertion";
  config: Record<string, unknown>;
  traceName: string | null;
};

export type ActionResult = { ok: true; message: string } | { ok: false; error: string };

/**
 * Every action re-checks access through TenantScope (the projectId comes from the client),
 * returns user-facing errors as values, and revalidates the pages that show evaluators.
 */
async function guarded<T>(projectId: string, what: string, fn: (scope: Awaited<ReturnType<typeof getScope>>) => Promise<T>): Promise<T | { ok: false; error: string }> {
  try {
    return await fn(await getScope());
  } catch (e) {
    if (e instanceof UnauthorizedError) return { ok: false, error: "Your session expired; sign in again." };
    if (e instanceof ForbiddenError) return { ok: false, error: "You don't have access to this project." };
    if (e instanceof EvaluatorInputError) return { ok: false, error: e.message };
    log.error("evaluator.action_failed", { projectId, what, error: e instanceof Error ? e.message : String(e) });
    return { ok: false, error: "Something went wrong; try again." };
  }
}

const refresh = (projectId: string) => {
  revalidatePath(`/projects/${projectId}/evaluations`);
  revalidatePath(`/projects/${projectId}`);
};

export async function saveEvaluatorAction(
  projectId: string,
  evaluatorId: string | null,
  payload: EvaluatorPayload,
  backfill: boolean
): Promise<ActionResult> {
  return guarded(projectId, "save", async (scope) => {
    if (evaluatorId) {
      const e = await scope.updateEvaluator(projectId, evaluatorId, payload);
      refresh(projectId);
      return { ok: true as const, message: `Saved "${e.name}". Changes apply to new runs.` };
    }
    const e = await scope.createEvaluator(projectId, payload, { backfill });
    refresh(projectId);
    return {
      ok: true as const,
      message: e.queued > 0
        ? `Created "${e.name}" and queued it for ${e.queued} recent trace${e.queued === 1 ? "" : "s"}.`
        : `Created "${e.name}". It will run on new traces.`,
    };
  });
}

export async function testEvaluatorAction(projectId: string, payload: EvaluatorPayload, traceId: string): Promise<TestOutcome> {
  const r = await guarded(projectId, "test", (scope) => scope.testEvaluator(projectId, payload, traceId));
  if ("ok" in r) return { kind: "error", message: r.error };
  revalidatePath(`/projects/${projectId}/evaluations`); // the judge-call count changed
  return r;
}

export async function setEvaluatorActiveAction(projectId: string, evaluatorId: string, active: boolean): Promise<ActionResult> {
  return guarded(projectId, "toggle", async (scope) => {
    await scope.setEvaluatorActive(projectId, evaluatorId, active);
    refresh(projectId);
    return { ok: true as const, message: active ? "Resumed: it runs on new traces again." : "Paused: new traces skip it; its results are kept." };
  });
}

export async function deleteEvaluatorAction(projectId: string, evaluatorId: string): Promise<ActionResult> {
  return guarded(projectId, "delete", async (scope) => {
    await scope.deleteEvaluator(projectId, evaluatorId);
    refresh(projectId);
    return { ok: true as const, message: "Evaluator and its results deleted." };
  });
}
