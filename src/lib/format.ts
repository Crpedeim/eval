/** Display formatters shared by every page. All return "—" for missing values. */

const DASH = "—";
const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

export const fmtInt = (v: number | null | undefined) => (isNum(v) ? Math.round(v).toLocaleString("en-US") : DASH);

/** 5013 -> "5.0k", 1250000 -> "1.3M". */
export function fmtCompact(v: number | null | undefined) {
  if (!isNum(v)) return DASH;
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
}

/** Money with enough precision to be meaningful for tiny per-call costs. */
export function fmtUsd(v: number | null | undefined) {
  if (!isNum(v)) return DASH;
  if (v === 0) return "$0";
  const a = Math.abs(v);
  const digits = a >= 100 ? 0 : a >= 1 ? 2 : a >= 0.01 ? 3 : a >= 0.0001 ? 5 : 7;
  return `$${v.toFixed(digits)}`;
}

/** 950 -> "950 ms", 2693 -> "2.69 s", 61000 -> "61.0 s". */
export function fmtMs(v: number | null | undefined) {
  if (!isNum(v)) return DASH;
  if (v < 1000) return `${Math.round(v)} ms`;
  return `${(v / 1000).toFixed(v < 10_000 ? 2 : 1)} s`;
}

export const fmtPct = (v: number | null | undefined, digits = 1) => (isNum(v) ? `${(v * 100).toFixed(digits)}%` : DASH);

export const fmtScore = (v: number | null | undefined, digits = 2) => (isNum(v) ? v.toFixed(digits) : DASH);

/** "3m ago", "5h ago", "2d ago", then a date. */
export function fmtAgo(iso: string | Date | null | undefined, now = Date.now()) {
  if (!iso) return DASH;
  const t = typeof iso === "string" ? Date.parse(iso) : iso.getTime();
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86_400) return `${Math.floor(s / 86_400)}d ago`;
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export const fmtDateTime = (iso: string | Date) =>
  new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** Relative change, e.g. 0.12 for +12%; null when there is no previous value to compare. */
export function delta(current: number | null | undefined, previous: number | null | undefined) {
  if (!isNum(current) || !isNum(previous) || previous === 0) return null;
  return (current - previous) / previous;
}
