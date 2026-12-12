/**
 * The public, read-only demo: one project (env DEMO_PROJECT_ID) shown at /demo without sign-in.
 *
 * Safety: the project id comes from the environment only, never from the request; trace and
 * eval-run lookups are scoped to that project (null -> 404).
 *
 * Caching: results are cached for 5 minutes with unstable_cache (this app does not use Cache
 * Components). Every cached function takes the project id as an argument, so it is part of the
 * cache key: changing DEMO_PROJECT_ID can never serve a stale result for another id (or a
 * cached "no demo"). Time windows end at the demo's newest trace, so its charts stay full as
 * the seeded data ages.
 */
import { unstable_cache } from "next/cache";
import { db } from "./db";
import { latestTraceAt } from "./metrics";
import {
  evaluationsOverview, projectOverview, projectTraces, ragEvalRunReport, ragOverview, traceDetail,
  type TraceFilters,
} from "./project-data";

const opts = { revalidate: 300, tags: ["demo"] };

export const demoProjectId = () => process.env.DEMO_PROJECT_ID || null;

const cachedProject = unstable_cache(
  (id: string) => db.project.findUnique({ where: { id }, select: { id: true, name: true } }),
  ["demo-project"],
  opts
);

/** Windows end just after the newest trace (or now, for an empty project). */
const cachedAnchor = unstable_cache(
  async (id: string) => {
    const t = await latestTraceAt(id);
    return (t ? new Date(t.getTime() + 1000) : new Date()).toISOString();
  },
  ["demo-anchor"],
  opts
);

const cachedOverview = unstable_cache(
  async (id: string, days: number) => projectOverview(id, { days, until: new Date(await cachedAnchor(id)) }),
  ["demo-overview"],
  opts
);
const cachedTraces = unstable_cache((id: string, f: TraceFilters) => projectTraces(id, f), ["demo-traces"], opts);
const cachedTrace = unstable_cache((id: string, traceId: string) => traceDetail(id, traceId), ["demo-trace"], opts);
const cachedEvaluations = unstable_cache(
  async (id: string, days: number) => evaluationsOverview(id, { days, until: new Date(await cachedAnchor(id)) }),
  ["demo-evaluations"],
  opts
);
const cachedRag = unstable_cache(
  async (id: string, days: number) => ragOverview(id, { days, until: new Date(await cachedAnchor(id)) }),
  ["demo-rag"],
  opts
);
const cachedRagRun = unstable_cache((id: string, runId: string) => ragEvalRunReport(id, runId), ["demo-rag-run"], opts);

/** Runs `read` for the configured demo project, or returns null when there is none. */
async function forDemo<T>(read: (id: string) => Promise<T>): Promise<T | null> {
  const id = demoProjectId();
  if (!id || !(await cachedProject(id))) return null;
  return read(id);
}

export const demoProject = async () => {
  const id = demoProjectId();
  return id ? cachedProject(id) : null;
};
export const demoOverview = (days: number) => forDemo((id) => cachedOverview(id, days));
export const demoTraces = (f: TraceFilters) => forDemo((id) => cachedTraces(id, f));
export const demoTrace = (traceId: string) => forDemo((id) => cachedTrace(id, traceId));
export const demoEvaluations = (days: number) => forDemo((id) => cachedEvaluations(id, days));
export const demoRag = (days: number) => forDemo((id) => cachedRag(id, days));
export const demoRagRun = (runId: string) => forDemo((id) => cachedRagRun(id, runId));
