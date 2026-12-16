import { NextRequest, NextResponse } from "next/server";
import { authenticateApiKey } from "@/lib/authenticate-request";
import { ExperimentInput } from "@/lib/gate/config";
import { createExperiment, experimentView } from "@/lib/gate/experiments";
import { respond } from "./respond";

/** Start a CI gate run (or return the identical one: CI re-runs spend nothing). docs/CI_GATE.md */
export async function POST(req: NextRequest) {
  const auth = await authenticateApiKey(req.headers.get("authorization"));
  if (!auth) return NextResponse.json({ error: "invalid api key" }, { status: 401 });
  const body = await req.json().catch(() => undefined);
  if (body === undefined) return NextResponse.json({ error: "invalid json" }, { status: 400 });
  const parsed = ExperimentInput.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "validation failed", details: parsed.error.flatten() }, { status: 422 });
  return respond("gate.create_failed", auth.project.id, async () => {
    const { experiment, reused } = await createExperiment(auth.project.id, parsed.data);
    const view = await experimentView(auth.project.id, experiment.id);
    return NextResponse.json({ ...view, reused }, { status: reused ? 200 : 201 });
  });
}
