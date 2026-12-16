import type { TraceFilters, TraceResultFilter } from "./project-data";

const RESULTS: TraceResultFilter[] = ["pass", "fail", "error", "pending"];

/** Trace list filters from the URL, validated (unknown values are ignored). */
export function parseTraceFilters(sp: Record<string, string | string[] | undefined>): TraceFilters {
  const one = (k: string) => {
    const v = sp[k];
    return (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
  };
  const result = one("result");
  const experiment = one("experiment");
  return {
    ...(experiment && /^[a-z0-9]{10,40}$/.test(experiment) && { experiment }),
    q: one("q")?.slice(0, 200),
    model: one("model")?.slice(0, 200),
    result: RESULTS.includes(result as TraceResultFilter) ? (result as TraceResultFilter) : undefined,
    page: Math.max(Number(one("page")) || 1, 1),
  };
}
