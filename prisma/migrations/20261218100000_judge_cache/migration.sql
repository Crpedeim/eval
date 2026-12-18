-- AlterTable
ALTER TABLE "EvalRun" ADD COLUMN     "cached" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "JudgeCache" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "reasoning" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "promptTokens" INTEGER NOT NULL,
    "completionTokens" INTEGER NOT NULL,
    "costUsd" DECIMAL(14,8) NOT NULL,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "lastHitAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JudgeCache_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "JudgeCache_createdAt_idx" ON "JudgeCache"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "JudgeCache_projectId_key_key" ON "JudgeCache"("projectId", "key");

-- AddForeignKey
ALTER TABLE "JudgeCache" ADD CONSTRAINT "JudgeCache_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

