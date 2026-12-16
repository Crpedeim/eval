import { NextRequest, NextResponse } from "next/server";
import { authenticateApiKey } from "@/lib/authenticate-request";
import { requestDrain } from "@/lib/gate/drain-trigger";
import { experimentView, sealExperiment } from "@/lib/gate/experiments";
import { respond } from "../../respond";

/** Every case has been answered: judge and score now. Idempotent. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ experimentId: string }> }) {
  const auth = await authenticateApiKey(req.headers.get("authorization"));
  if (!auth) return NextResponse.json({ error: "invalid api key" }, { status: 401 });
  const { experimentId } = await params;
  return respond("gate.seal_failed", auth.project.id, async () => {
    await sealExperiment(auth.project.id, experimentId);
    const worker = await requestDrain(`seal ${experimentId}`);
    return NextResponse.json({ ...(await experimentView(auth.project.id, experimentId)), worker });
  });
}
