import { NextRequest, NextResponse } from "next/server";
import { authenticateApiKey } from "@/lib/authenticate-request";
import { DatasetVersionInput } from "@/lib/gate/config";
import { createDatasetVersion } from "@/lib/gate/datasets";
import { log } from "@/lib/logger";

/** Register a dataset version for CI gate runs (idempotent by content). See docs/CI_GATE.md. */
export async function POST(req: NextRequest) {
  const auth = await authenticateApiKey(req.headers.get("authorization"));
  if (!auth) return NextResponse.json({ error: "invalid api key" }, { status: 401 });
  const body = await req.json().catch(() => undefined);
  if (body === undefined) return NextResponse.json({ error: "invalid json" }, { status: 400 });
  const parsed = DatasetVersionInput.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "validation failed", details: parsed.error.flatten() }, { status: 422 });
  }
  try {
    const { version, created } = await createDatasetVersion(auth.project.id, parsed.data.name, parsed.data.cases);
    return NextResponse.json(
      { id: version.id, contentHash: version.contentHash, caseCount: version.caseCount, created },
      { status: created ? 201 : 200 }
    );
  } catch (e) {
    log.error("dataset.version_failed", { projectId: auth.project.id, error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
