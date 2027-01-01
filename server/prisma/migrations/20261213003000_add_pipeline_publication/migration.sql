ALTER TABLE "PipelineDataset" ADD COLUMN "publishedRevision" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "PipelineRun"
  ADD COLUMN "candidateExpiresAt" TIMESTAMP(3),
  ADD COLUMN "candidatePrunedAt" TIMESTAMP(3),
  ADD COLUMN "publishedAt" TIMESTAMP(3);

CREATE TABLE "PipelinePublication" (
  "datasetId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "runId" TEXT NOT NULL,
  "outputStepId" TEXT NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PipelinePublication_pkey" PRIMARY KEY ("datasetId", "revision"),
  CONSTRAINT "PipelinePublication_datasetId_fkey" FOREIGN KEY ("datasetId") REFERENCES "PipelineDataset"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PipelinePublication_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PipelineRun"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PipelinePublication_runId_key" ON "PipelinePublication"("runId");
CREATE INDEX "PipelineRun_candidate_retention_idx" ON "PipelineRun"("status", "publishedAt", "candidatePrunedAt", "candidateExpiresAt");
