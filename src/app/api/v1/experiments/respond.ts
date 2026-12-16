import { NextResponse } from "next/server";
import { GateError } from "@/lib/gate/experiments";
import { log } from "@/lib/logger";

/** Run a gate API handler: GateErrors become their status and message, anything else a 500. */
export async function respond(event: string, projectId: string, fn: () => Promise<NextResponse>) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof GateError) return NextResponse.json({ error: e.message, ...e.details }, { status: e.status });
    log.error(event, { projectId, error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
