import type { Prisma } from "@/generated/prisma/client";
import { db } from "./db";

/**
 * Daily LLM-judge limit per project. The site is public and every judge call is billed to
 * the deployment's Gemini key, so each project gets JUDGE_DAILY_LIMIT calls per UTC day
 * (default 200). Projects listed in JUDGE_LIMIT_EXEMPT_PROJECTS (comma-separated ids) are
 * counted but never limited. Every real call counts, retries included.
 */
export function judgeDailyLimit(): number {
  const v = Number(process.env.JUDGE_DAILY_LIMIT ?? 200);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 200;
}

export function isJudgeLimitExempt(projectId: string): boolean {
  return (process.env.JUDGE_LIMIT_EXEMPT_PROJECTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .includes(projectId);
}

/**
 * Reserve one judge call for today. Atomic: concurrent workers can't overshoot, because the
 * increment only happens while the count is under the limit. Returns false at the limit.
 */
export async function reserveJudgeCall(projectId: string): Promise<boolean> {
  const exempt = isJudgeLimitExempt(projectId);
  const limit = exempt ? 2_147_483_647 : judgeDailyLimit();
  if (limit <= 0) return false;
  const rows = await db.$queryRaw<{ calls: number }[]>`
    insert into "JudgeUsage" ("projectId", "day", "calls")
    values (${projectId}, (now() at time zone 'utc')::date, 1)
    on conflict ("projectId", "day") do update set "calls" = "JudgeUsage"."calls" + 1
      where "JudgeUsage"."calls" < ${limit}
    returning "calls"`;
  return rows.length > 0;
}

/** Judge calls used today (UTC) and the limit, for the dashboard. limit is null if exempt. */
export async function judgeUsageToday(projectId: string): Promise<{ used: number; limit: number | null }> {
  const rows = await db.$queryRaw<{ calls: number }[]>`
    select "calls" from "JudgeUsage"
    where "projectId" = ${projectId} and "day" = (now() at time zone 'utc')::date`;
  return { used: rows[0]?.calls ?? 0, limit: isJudgeLimitExempt(projectId) ? null : judgeDailyLimit() };
}

/**
 * CI gate runs have their own daily budget (CI_JUDGE_DAILY_LIMIT, default 600), reserved in
 * full when an experiment is created, so a run either has all its judge calls or doesn't start.
 */
export function ciJudgeDailyLimit(): number {
  const v = Number(process.env.CI_JUDGE_DAILY_LIMIT ?? 600);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 600;
}

/**
 * Reserve n CI judge calls for today, all or nothing, inside the caller's transaction (so a
 * rolled-back experiment gives them back). Returns ok, or the remaining budget.
 */
export async function reserveCiJudgeCalls(
  tx: Prisma.TransactionClient, projectId: string, n: number
): Promise<{ ok: true } | { ok: false; remaining: number; limit: number }> {
  if (n <= 0) return { ok: true };
  const limit = isJudgeLimitExempt(projectId) ? 2_147_483_647 : ciJudgeDailyLimit();
  if (n <= limit) {
    const rows = await tx.$queryRaw<{ ciCalls: number }[]>`
      insert into "JudgeUsage" ("projectId", "day", "calls", "ciCalls")
      values (${projectId}, (now() at time zone 'utc')::date, 0, ${n})
      on conflict ("projectId", "day") do update set "ciCalls" = "JudgeUsage"."ciCalls" + ${n}
        where "JudgeUsage"."ciCalls" + ${n} <= ${limit}
      returning "ciCalls"`;
    if (rows.length > 0) return { ok: true };
  }
  const used = await tx.$queryRaw<{ ciCalls: number }[]>`
    select "ciCalls" from "JudgeUsage"
    where "projectId" = ${projectId} and "day" = (now() at time zone 'utc')::date`;
  return { ok: false, remaining: Math.max(0, limit - (used[0]?.ciCalls ?? 0)), limit };
}

/**
 * Give back CI judge calls a gate run reserved but didn't make (judge-cache hits, app errors),
 * to the day they were reserved. Inside the caller's transaction, which also completes the
 * run, so a retried score job can't refund twice.
 */
export async function releaseCiJudgeCalls(tx: Prisma.TransactionClient, projectId: string, reservedAt: Date, n: number) {
  if (n <= 0) return;
  await tx.$executeRaw`
    update "JudgeUsage" set "ciCalls" = greatest("ciCalls" - ${n}, 0)
    where "projectId" = ${projectId} and "day" = (${reservedAt}::timestamptz at time zone 'utc')::date`;
}
