CREATE TYPE "PipelineRunTrigger" AS ENUM ('MANUAL', 'SCHEDULE', 'BACKFILL');

ALTER TABLE "PipelineRun"
    ADD COLUMN "trigger" "PipelineRunTrigger" NOT NULL DEFAULT 'MANUAL',
    ADD COLUMN "intervalStart" TIMESTAMP(3),
    ADD COLUMN "intervalEnd" TIMESTAMP(3),
    ADD CONSTRAINT "PipelineRun_data_interval_check" CHECK (
        ("trigger" = 'MANUAL' AND "intervalStart" IS NULL AND "intervalEnd" IS NULL)
        OR ("trigger" <> 'MANUAL' AND "intervalStart" IS NOT NULL AND "intervalEnd" IS NOT NULL AND "intervalEnd" > "intervalStart")
    );

CREATE TABLE "PipelineSchedule" (
    "pipelineId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "timezone" TEXT NOT NULL,
    "localTime" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT FALSE,
    "nextAt" TIMESTAMP(3),
    "lastSlotAt" TIMESTAMP(3),
    "lastOutcome" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PipelineSchedule_pkey" PRIMARY KEY ("pipelineId"),
    CONSTRAINT "PipelineSchedule_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipeline"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PipelineSchedule_pipelineId_revision_fkey" FOREIGN KEY ("pipelineId", "revision") REFERENCES "PipelineVersion"("pipelineId", "revision") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PipelineSchedule_pipelineId_revision_key" ON "PipelineSchedule"("pipelineId", "revision");
CREATE INDEX "PipelineSchedule_enabled_nextAt_idx" ON "PipelineSchedule"("enabled", "nextAt");
CREATE INDEX "PipelineRun_pipelineId_revision_intervalEnd_createdAt_idx" ON "PipelineRun"("pipelineId", "revision", "intervalEnd", "createdAt");
