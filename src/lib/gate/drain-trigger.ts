import { db } from "../db";
import { log } from "../logger";

/**
 * Start the worker now instead of at the next scheduled drain (every 15 min), so a CI run
 * isn't left waiting. DRAIN_TRIGGER_JOB is the Cloud Run job's resource name
 * ("projects/P/locations/R/jobs/eval-drain"); unset (local, or worker pool on) = no-op.
 * Debounced through one row: at most one start per 30 s across all web instances. A failure
 * is logged, not thrown: the scheduled drain is the backstop.
 */
export async function requestDrain(reason: string): Promise<"started" | "debounced" | "disabled" | "failed"> {
  const job = process.env.DRAIN_TRIGGER_JOB;
  if (!job) return "disabled";
  try {
    const won = await db.$queryRaw<{ id: number }[]>`
      insert into "DrainRequest" ("id", "requestedAt") values (1, now())
      on conflict ("id") do update set "requestedAt" = now()
        where "DrainRequest"."requestedAt" < now() - interval '30 seconds'
      returning "id"`;
    if (won.length === 0) return "debounced";

    // The runtime service account's token from the metadata server (Cloud Run only).
    const tok = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
      headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(3000),
    });
    if (!tok.ok) throw new Error(`metadata token ${tok.status}`);
    const { access_token } = (await tok.json()) as { access_token: string };
    const res = await fetch(`https://run.googleapis.com/v2/${job}:run`, {
      method: "POST",
      headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`jobs.run ${res.status} ${(await res.text()).slice(0, 200)}`);
    log.info("gate.drain_started", { reason });
    return "started";
  } catch (e) {
    log.warn("gate.drain_start_failed", { reason, error: e instanceof Error ? e.message : String(e) });
    return "failed";
  }
}
