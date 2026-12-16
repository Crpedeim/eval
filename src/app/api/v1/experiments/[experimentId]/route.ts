import { NextRequest, NextResponse } from "next/server";
import { authenticateApiKey } from "@/lib/authenticate-request";
import { experimentView } from "@/lib/gate/experiments";
import { respond } from "../respond";

/** A gate run's status, progress and (once complete) verdict. Scoped to the key's project. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ experimentId: string }> }) {
  const auth = await authenticateApiKey(req.headers.get("authorization"));
  if (!auth) return NextResponse.json({ error: "invalid api key" }, { status: 401 });
  const { experimentId } = await params;
  return respond("gate.view_failed", auth.project.id, async () =>
    NextResponse.json(await experimentView(auth.project.id, experimentId)));
}
