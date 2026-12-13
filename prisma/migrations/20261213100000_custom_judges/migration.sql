-- Settled-without-verdict state for evaluator runs (not applicable, or daily judge limit).
ALTER TYPE "EvalStatus" ADD VALUE IF NOT EXISTS 'skipped';

-- LLM-judge calls per project per UTC day.
CREATE TABLE "JudgeUsage" (
    "projectId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "JudgeUsage_pkey" PRIMARY KEY ("projectId", "day")
);

ALTER TABLE "JudgeUsage" ADD CONSTRAINT "JudgeUsage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
