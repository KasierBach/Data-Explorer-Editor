ALTER TYPE "PipelineDatasetKind" ADD VALUE 'POSTGRES_SOURCE';
ALTER TYPE "PipelineDatasetKind" ADD VALUE 'POSTGRES_OUTPUT';

ALTER TABLE "PipelineDataset" ADD COLUMN "postgresBinding" JSONB;
