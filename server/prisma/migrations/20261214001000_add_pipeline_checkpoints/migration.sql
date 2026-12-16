ALTER TABLE "PipelineRun" ADD COLUMN "incrementalCandidate" JSONB;

CREATE TABLE "PipelineCheckpoint" (
    "pipelineId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "runId" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PipelineCheckpoint_pkey" PRIMARY KEY ("pipelineId", "revision"),
    CONSTRAINT "PipelineCheckpoint_pipelineId_revision_fkey" FOREIGN KEY ("pipelineId", "revision") REFERENCES "PipelineVersion"("pipelineId", "revision") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PipelineCheckpoint_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PipelineRun"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PipelineCheckpoint_runId_key" ON "PipelineCheckpoint"("runId");
