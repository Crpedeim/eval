import type { Prisma } from "@/generated/prisma/client";
import { db } from "../db";
import { datasetHash, type DatasetCaseInput } from "./config";

/**
 * Register a dataset version. Versions are immutable and content-addressed: posting the same
 * cases again (in any order) returns the existing version; any change makes a new one.
 */
export async function createDatasetVersion(projectId: string, name: string, cases: DatasetCaseInput[]) {
  const contentHash = datasetHash(cases);
  const dataset = await db.dataset.upsert({
    where: { projectId_name: { projectId, name } },
    update: {},
    create: { projectId, name },
  });
  const existing = await db.datasetVersion.findUnique({
    where: { datasetId_contentHash: { datasetId: dataset.id, contentHash } },
  });
  if (existing) return { version: existing, created: false };
  try {
    const version = await db.datasetVersion.create({
      data: {
        datasetId: dataset.id, contentHash, caseCount: cases.length,
        cases: {
          create: cases.map((c) => ({
            key: c.key, input: c.input, expected: c.expected ?? null,
            ...(c.metadata ? { metadata: c.metadata as Prisma.InputJsonValue } : {}),
          })),
        },
      },
    });
    return { version, created: true };
  } catch (e) {
    // Two concurrent posts of the same content: the unique index lets one win.
    if ((e as { code?: string }).code === "P2002") {
      const version = await db.datasetVersion.findUniqueOrThrow({
        where: { datasetId_contentHash: { datasetId: dataset.id, contentHash } },
      });
      return { version, created: false };
    }
    throw e;
  }
}
