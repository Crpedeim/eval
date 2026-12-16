-- CreateEnum
CREATE TYPE "ExperimentStatus" AS ENUM ('running', 'sealed', 'scoring', 'complete', 'failed');

-- CreateEnum
CREATE TYPE "Verdict" AS ENUM ('pass', 'fail', 'inconclusive');

-- AlterTable
ALTER TABLE "Trace" ADD COLUMN     "caseKey" TEXT,
ADD COLUMN     "experimentId" TEXT,
ADD COLUMN     "repeatIndex" INTEGER;

-- AlterTable
ALTER TABLE "JudgeUsage" ADD COLUMN     "ciCalls" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "EvalRun" ADD COLUMN     "configHash" TEXT;

-- CreateTable
CREATE TABLE "Dataset" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Dataset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatasetVersion" (
    "id" TEXT NOT NULL,
    "datasetId" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "caseCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DatasetVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatasetCase" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "input" TEXT NOT NULL,
    "expected" TEXT,
    "metadata" JSONB,

    CONSTRAINT "DatasetCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Experiment" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "datasetVersionId" TEXT NOT NULL,
    "gitSha" TEXT,
    "gitRef" TEXT,
    "onDefaultBranch" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" TEXT NOT NULL,
    "status" "ExperimentStatus" NOT NULL DEFAULT 'running',
    "gateConfig" JSONB NOT NULL,
    "evaluatorHashes" JSONB NOT NULL,
    "expectedRuns" INTEGER NOT NULL DEFAULT 0,
    "judgeCallsReserved" INTEGER NOT NULL DEFAULT 0,
    "baselineExperimentId" TEXT,
    "verdict" "Verdict",
    "stats" JSONB,
    "error" TEXT,
    "costUsd" DECIMAL(14,8) NOT NULL DEFAULT 0,
    "deadlineAt" TIMESTAMP(3) NOT NULL,
    "sealedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Experiment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DrainRequest" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "requestedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DrainRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Dataset_projectId_name_key" ON "Dataset"("projectId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetVersion_datasetId_contentHash_key" ON "DatasetVersion"("datasetId", "contentHash");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetCase_versionId_key_key" ON "DatasetCase"("versionId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "Experiment_idempotencyKey_key" ON "Experiment"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Experiment_projectId_datasetVersionId_status_createdAt_idx" ON "Experiment"("projectId", "datasetVersionId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "Experiment_status_deadlineAt_idx" ON "Experiment"("status", "deadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX "Trace_experimentId_caseKey_repeatIndex_key" ON "Trace"("experimentId", "caseKey", "repeatIndex");

-- AddForeignKey
ALTER TABLE "Trace" ADD CONSTRAINT "Trace_experimentId_fkey" FOREIGN KEY ("experimentId") REFERENCES "Experiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dataset" ADD CONSTRAINT "Dataset_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetVersion" ADD CONSTRAINT "DatasetVersion_datasetId_fkey" FOREIGN KEY ("datasetId") REFERENCES "Dataset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatasetCase" ADD CONSTRAINT "DatasetCase_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "DatasetVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Experiment" ADD CONSTRAINT "Experiment_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Experiment" ADD CONSTRAINT "Experiment_datasetVersionId_fkey" FOREIGN KEY ("datasetVersionId") REFERENCES "DatasetVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

