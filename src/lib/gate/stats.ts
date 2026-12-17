/**
 * Statistics for the paired gate. Pure and deterministic (seeded RNG), so a verdict can be
 * recomputed exactly and every function is tested against values checkable by hand.
 *
 * Why paired: baseline and candidate answer the same cases, and case difficulty makes their
 * outcomes strongly correlated (a hard case tends to fail under both). Var(c − b) =
 * Var(c) + Var(b) − 2·Cov(b, c): comparing case by case cancels most of the difficulty
 * variance that a comparison of two independent pass rates would carry.
 */

/** mulberry32: a small, fast, seedable PRNG. Same seed, same sequence. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A 32-bit seed from a string (FNV-1a), e.g. from an experiment id. */
export function seedFrom(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

function logChoose(n: number, k: number) {
  let s = 0;
  for (let j = 1; j <= k; j++) s += Math.log(n - k + j) - Math.log(j);
  return s;
}

/**
 * Exact one-sided McNemar test for a regression. Only discordant cases carry information:
 * r went pass → fail, i went fail → pass. Under "no change" each discordant case is equally
 * likely to go either way, so r ~ Binomial(r + i, 1/2), and p = P(X ≥ r). Exact rather than
 * the chi-square approximation, which is poor at the 0–40 discordant cases seen here.
 */
export function mcnemarRegressionP(r: number, i: number): number {
  const m = r + i;
  if (m === 0) return 1;
  let p = 0;
  for (let k = r; k <= m; k++) p += Math.exp(logChoose(m, k) - m * Math.LN2);
  return Math.min(1, p);
}

/**
 * Paired bootstrap of the mean difference: resample cases (not runs) with replacement.
 * Returns the (alpha, 1 − alpha) percentiles: `lower` is the one-sided (1 − alpha) lower
 * bound used by non-inferiority; [lower, upper] is a two-sided (1 − 2·alpha) interval.
 */
export function pairedBootstrap(diffs: number[], alpha: number, rng: () => number, B = 4000) {
  const n = diffs.length;
  const mean = n ? diffs.reduce((a, b) => a + b, 0) / n : 0;
  if (n === 0) return { mean: 0, lower: 0, upper: 0 };
  const means = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += diffs[Math.floor(rng() * n)];
    means[b] = s / n;
  }
  means.sort();
  const at = (q: number) => means[Math.min(B - 1, Math.max(0, Math.floor(q * B)))];
  return { mean, lower: at(alpha), upper: at(1 - alpha) };
}

/**
 * Holm–Bonferroni step-down adjusted p-values (family-wise error control for "fail if any
 * evaluator regressed"). Sort ascending; the k-th smallest is compared with α / (m − k + 1);
 * adjusted values are made monotone. Returns them in the input order.
 */
export function holmAdjust(ps: number[]): number[] {
  const m = ps.length;
  const order = ps.map((p, i) => [p, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(m);
  let running = 0;
  order.forEach(([p, i], k) => {
    running = Math.max(running, Math.min(1, (m - k) * p));
    out[i] = running;
  });
  return out;
}

/** Binomial(n, p) draw by inversion (n is small here: at most a few hundred cases). */
function binomial(n: number, p: number, rng: () => number) {
  let k = 0;
  for (let j = 0; j < n; j++) if (rng() < p) k++;
  return k;
}

/**
 * Minimum detectable effect: the smallest pass-rate drop the regression-mode test would catch
 * with the given power, estimated by simulation. Each case is discordant by noise with
 * probability `noise` (half each way), and a regression of size e turns an extra share e of
 * cases pass → fail. Detected = p < alpha and the observed drop ≥ delta. An estimate under
 * that noise model, not a guarantee; Phase 4 checks the model against live A/A runs.
 */
export function minimumDetectableEffect(opts: {
  n: number; noise: number; alpha: number; delta: number; power?: number; trials?: number; rng: () => number;
}): number | null {
  const { n, alpha, delta, rng } = opts;
  const power = opts.power ?? 0.8, trials = opts.trials ?? 400;
  if (n === 0) return null;
  const noise = Math.min(Math.max(opts.noise, 0), 0.9);
  for (let step = 1; step <= 100; step++) {
    const e = step / 100;
    if (noise / 2 + e > 1) break;
    let hits = 0;
    for (let t = 0; t < trials; t++) {
      const r = binomial(n, noise / 2 + e, rng);
      const i = binomial(n - r, (noise / 2) / Math.max(1e-9, 1 - noise / 2 - e), rng);
      if (mcnemarRegressionP(r, i) < alpha && (r - i) / n >= delta) hits++;
    }
    if (hits / trials >= power) return e;
  }
  return null;
}

/**
 * One-way intraclass correlation, ICC(1), of repeated 0/1 outcomes per case: the share of
 * variance that is between cases (difficulty) rather than within a case (noise). Near 1:
 * repeats agree, so more cases help more than more repeats. Null when undefined.
 */
export function icc1(groups: number[][]): number | null {
  const gs = groups.filter((g) => g.length >= 2);
  if (gs.length < 2) return null;
  const k = Math.min(...gs.map((g) => g.length));
  const rows = gs.map((g) => g.slice(0, k));
  const n = rows.length;
  const grand = rows.flat().reduce((a, b) => a + b, 0) / (n * k);
  const means = rows.map((g) => g.reduce((a, b) => a + b, 0) / k);
  const msb = (k * means.reduce((s, m) => s + (m - grand) ** 2, 0)) / (n - 1);
  const msw = rows.reduce((s, g, i) => s + g.reduce((t, x) => t + (x - means[i]) ** 2, 0), 0) / (n * (k - 1));
  const den = msb + (k - 1) * msw;
  if (den === 0) return null; // every outcome identical: no variance to apportion
  return (msb - msw) / den;
}
