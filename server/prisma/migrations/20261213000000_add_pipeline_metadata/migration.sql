-- CreateEnum
CREATE TYPE "PipelineDatasetKind" AS ENUM ('SAMPLE_ORDERS', 'SAMPLE_PRODUCTS', 'PARQUET_OUTPUT');

-- CreateTable
CREATE TABLE "PipelineDataset" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "PipelineDatasetKind" NOT NULL,
    "ownerId" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "PipelineDataset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Pipeline" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "draft" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "ownerId" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Pipeline_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PipelineVersion" (
    "pipelineId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "graph" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PipelineVersion_pkey" PRIMARY KEY ("pipelineId","revision")
);

-- CreateIndex
CREATE INDEX "PipelineDataset_ownerId_organizationId_createdAt_idx" ON "PipelineDataset"("ownerId", "organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "PipelineDataset_organizationId_createdAt_idx" ON "PipelineDataset"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "Pipeline_ownerId_organizationId_updatedAt_idx" ON "Pipeline"("ownerId", "organizationId", "updatedAt");

-- CreateIndex
CREATE INDEX "Pipeline_organizationId_updatedAt_idx" ON "Pipeline"("organizationId", "updatedAt");

-- AddForeignKey
ALTER TABLE "PipelineDataset" ADD CONSTRAINT "PipelineDataset_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PipelineDataset" ADD CONSTRAINT "PipelineDataset_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Pipeline" ADD CONSTRAINT "Pipeline_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Pipeline" ADD CONSTRAINT "Pipeline_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PipelineVersion" ADD CONSTRAINT "PipelineVersion_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipeline"("id") ON DELETE CASCADE ON UPDATE CASCADE;
