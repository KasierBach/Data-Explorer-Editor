ALTER TABLE "PipelineDataset" ADD COLUMN "activePublicationRevision" INTEGER;

ALTER TABLE "PipelineDataset" ADD CONSTRAINT "PipelineDataset_active_publication_check"
CHECK ("activePublicationRevision" >= 1 AND "activePublicationRevision" <= "publishedRevision");
