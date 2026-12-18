import { db } from "../db";
import { PermanentError } from "../errors";
import { evaluatorConfigHash } from "../gate/config";
import { cachedVerdict, judgeCacheEnabled, judgeCacheKey, storeVerdict } from "../judge-cache";
import { reserveJudgeCall } from "../judge-usage";
import { getEvaluator } from ".";
import { ragContext } from "./context";
import { SkipEvaluation, type EvalResult } from "./types";

export const NO_PASSAGES =
  "skipped: no retrieved passages in this trace (send them as metadata.documents on a span with kind \"retrieval\")";
export const LIMIT_REACHED = "skipped: the project's daily LLM-judge limit was reached";
export const APP_FAILED = "skipped: the app failed on this case, which the gate counts as a fail for every evaluator";

type EvaluatorRow = { type: string; config: unknown; projectId: string };

/**
 * Run one evaluator on one trace: parse its config, load the retrieved passages if it needs
 * them, reserve a judge call if it calls a model, run it. Used by the worker and by the
 * dashboard's "Test" button. Throws SkipEvaluation (settle as skipped), PermanentError
 * (bad config), or whatever the evaluator throws.
 */
export async function evaluateTrace(
  evaluator: EvaluatorRow, traceId: string,
  /** judgeLimit: false is for the offline validation harness, which judges on purpose. */
  opts: { judgeLimit?: boolean } = {},
): Promise<EvalResult> {
  const impl = getEvaluator(evaluator.type);
  if (!impl) throw new PermanentError(`no implementation for type ${evaluator.type}`);

  const parsed = impl.configSchema.safeParse(evaluator.config);
  if (!parsed.success) throw new PermanentError(`invalid config: ${parsed.error.message}`);
  const config = parsed.data as never;

  const trace = await db.trace.findUnique({
    where: { id: traceId },
    select: { projectId: true, input: true, output: true, model: true, metadata: true, experimentId: true, repeatIndex: true, status: true },
  });
  if (!trace) throw new PermanentError(`trace ${traceId} not found`);
  if (trace.projectId !== evaluator.projectId) throw new PermanentError("trace and evaluator are in different projects");

  // In a gate run an app error is already a fail; judging its empty output would only cost money.
  if (trace.experimentId && trace.status === "error") throw new SkipEvaluation(APP_FAILED);

  let rag;
  if (impl.needsRag(config)) {
    const spans = await db.span.findMany({
      where: { traceId, kind: "retrieval" },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      select: { kind: true, metadata: true },
    });
    rag = ragContext(trace, spans) ?? undefined;
    if (!rag) throw new SkipEvaluation(NO_PASSAGES);
  }

  // A gate experiment reserved all its judge calls up front (CI budget), so its runs skip this.
  if (impl.callsModel(config) && !trace.experimentId && opts.judgeLimit !== false && !(await reserveJudgeCall(evaluator.projectId))) {
    throw new SkipEvaluation(LIMIT_REACHED);
  }

  const ctx = { input: trace.input, output: trace.output, model: trace.model, metadata: trace.metadata, rag };
  // Gate runs reuse an identical judgment (same evaluator config, model, prompt and repeat).
  const cacheKey = trace.experimentId && impl.callsModel(config) && impl.cacheMaterial && judgeCacheEnabled()
    ? judgeCacheKey(evaluatorConfigHash(evaluator.type, evaluator.config), impl.cacheMaterial(ctx, config), trace.repeatIndex ?? 0)
    : null;
  if (cacheKey) {
    const hit = await cachedVerdict(evaluator.projectId, cacheKey);
    if (hit) return hit;
  }
  const result = await impl.run(ctx, config);
  if (cacheKey) await storeVerdict(evaluator.projectId, cacheKey, result);
  return result;
}
