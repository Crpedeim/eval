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
