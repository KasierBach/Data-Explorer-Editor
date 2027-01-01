ALTER TABLE "PipelineRun"
  ADD COLUMN "retryOfId" TEXT,
  ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "inputFingerprint" TEXT;

CREATE UNIQUE INDEX "PipelineRun_retryOfId_key" ON "PipelineRun"("retryOfId");
ALTER TABLE "PipelineRun"
  ADD CONSTRAINT "PipelineRun_retryOfId_fkey" FOREIGN KEY ("retryOfId") REFERENCES "PipelineRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
