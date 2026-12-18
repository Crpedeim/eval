/**
 * Judge cache for CI gate runs. A verdict is keyed by exactly what produced it:
 *
 *   key = sha256({ configHash, material, sample })
 *
 * - configHash: the evaluator's type, parsed config (rubric, threshold, mode) and the concrete
 *   judge model id. A changed rubric or model never hits an old verdict.
 * - material: what the judge was shown (system prompt and the full prompt: input, reference,
 *   passages, answer). Anything the judge didn't see doesn't affect the key.
 * - sample: the repeat index. With repeats, each repeat keeps its own verdict, so repeats of an
 *   identical answer still sample the judge independently on the first run.
 *
 * Why it matters beyond cost: an answer that didn't change gets the baseline's verdict, so it
 * can't flip on judge noise. Discordant cases then come from answers that changed, which is
 * what the paired test should see; that raises power. (The test is already calibrated, so the
 * false-alarm rate barely moves.)
 *
 * JUDGE_CACHE=off disables it; JUDGE_CACHE_TTL_DAYS (default 30) bounds how old a hit may be,
 * so a judge model that drifts under the same id is re-asked eventually.
 */
import { Prisma } from "@/generated/prisma/client";
import { db } from "./db";
import { sha256, stableStringify } from "./gate/config";
import type { EvalResult } from "./evaluators/types";

export function judgeCacheEnabled() {
  return (process.env.JUDGE_CACHE ?? "on").toLowerCase() !== "off";
}

export function judgeCacheTtlDays() {
  const v = Number(process.env.JUDGE_CACHE_TTL_DAYS ?? 30);
  return Number.isFinite(v) && v > 0 ? v : 30;
}

export function judgeCacheKey(configHash: string, material: unknown, sample: number): string {
  return sha256(stableStringify({ v: 1, configHash, material, sample }));
}

/** A fresh cached verdict, counted as a hit; null on a miss. */
export async function cachedVerdict(projectId: string, key: string): Promise<EvalResult | null> {
  const since = new Date(Date.now() - judgeCacheTtlDays() * 86_400_000);
  const rows = await db.judgeCache.updateManyAndReturn({
    where: { projectId, key, createdAt: { gte: since } },
    data: { hits: { increment: 1 }, lastHitAt: new Date() },
    select: { score: true, passed: true, reasoning: true, model: true },
  });
  const c = rows[0];
  if (!c) return null;
  return { score: c.score, passed: c.passed, reasoning: c.reasoning, cached: true, usage: { model: c.model, promptTokens: 0, completionTokens: 0, costUsd: 0, latencyMs: 0 } };
}

/** Store a judged verdict. An existing (or concurrently written) entry is replaced only if stale. */
export async function storeVerdict(projectId: string, key: string, r: EvalResult) {
  if (!r.usage) return;
  const since = new Date(Date.now() - judgeCacheTtlDays() * 86_400_000);
  const data = {
    score: r.score, passed: r.passed, reasoning: r.reasoning, model: r.usage.model,
    promptTokens: r.usage.promptTokens, completionTokens: r.usage.completionTokens,
    costUsd: new Prisma.Decimal(r.usage.costUsd), createdAt: new Date(), hits: 0, lastHitAt: null,
  };
  try {
    await db.judgeCache.create({ data: { projectId, key, ...data } });
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    await db.judgeCache.updateMany({ where: { projectId, key, createdAt: { lt: since } }, data });
  }
}
