-- CreateEnum
CREATE TYPE "PipelineRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'CANCELLED', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "PipelineRun" (
    "id" TEXT NOT NULL,
    "pipelineId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "PipelineRunStatus" NOT NULL DEFAULT 'QUEUED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "deadlineAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "errorCode" TEXT,
    "manifest" JSONB,

    CONSTRAINT "PipelineRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PipelineRun_status_createdAt_idx" ON "PipelineRun"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PipelineRun_status_deadlineAt_idx" ON "PipelineRun"("status", "deadlineAt");

-- CreateIndex
CREATE INDEX "PipelineRun_requestedBy_status_idx" ON "PipelineRun"("requestedBy", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PipelineRun_pipelineId_idempotencyKey_key" ON "PipelineRun"("pipelineId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "PipelineRun" ADD CONSTRAINT "PipelineRun_pipelineId_revision_fkey" FOREIGN KEY ("pipelineId", "revision") REFERENCES "PipelineVersion"("pipelineId", "revision") ON DELETE CASCADE ON UPDATE CASCADE;
