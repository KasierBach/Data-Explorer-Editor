import {
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  StreamableFile,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  OrganizationRole,
  PipelineDatasetKind,
  PipelineRunStatus,
  PipelineRunTrigger,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { openVerifiedArtifact } from './pipeline-artifact';
import {
  readPipelineCheckpointCandidate,
  SOURCE_SNAPSHOT,
} from './pipeline-checkpoint';
import { readPipelinePreview } from './pipeline-preview';
import { pipelineIntakePaused } from './pipeline-runtime';
import { PipelinesService, visibleResource } from './pipelines.service';
import {
  PipelinePostgresBindings,
  type PipelinePostgresTargetBinding,
} from './pipeline-postgres-bindings';
import {
  verifyPipelinePostgresReceipt,
  readPipelinePostgresPage,
  type PipelinePostgresReceipt,
} from './pipeline-postgres-target';

const publicationFields = {
  datasetId: true,
  revision: true,
  runId: true,
  outputStepId: true,
  publishedAt: true,
  run: { select: { pipelineId: true, revision: true, manifest: true } },
} satisfies Prisma.PipelinePublicationSelect;

@Injectable()
export class PipelinePublicationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelines: PipelinesService,
    @Optional() private readonly postgres?: PipelinePostgresBindings,
  ) {}

  async publish(
    actorId: string,
    pipelineId: string,
    runId: string,
    expectedRevision: number,
  ) {
    await this.pipelines.requireOwnedPipeline(this.prisma, actorId, pipelineId);
    const run = await this.prisma.pipelineRun.findFirst({
      where: { id: runId, pipelineId, requestedBy: actorId },
      select: {
        status: true,
        trigger: true,
        revision: true,
        manifest: true,
        deadlineAt: true,
        finishedAt: true,
        candidatePrunedAt: true,
        incrementalCandidate: true,
        publication: { select: publicationFields },
      },
    });
    if (!run) throw new NotFoundException('Pipeline run not found');
    if (run.trigger === PipelineRunTrigger.BACKFILL) {
      throw new ConflictException(
        'A backfill can be inspected without replacing the published output.',
      );
    }
    const version = await this.pipelines.resolveRunnableVersion(
      this.prisma,
      actorId,
      pipelineId,
      run.revision,
    );
    const output = version.graph.steps.find((step) => step.kind === 'output');
    if (
      !output ||
      run.status !== PipelineRunStatus.SUCCEEDED ||
      !run.finishedAt ||
      !run.deadlineAt ||
      run.finishedAt >= run.deadlineAt ||
      run.candidatePrunedAt
    ) {
      throw new ConflictException('Pipeline run has no eligible candidate');
    }
    if (run.publication) return run.publication;
    if (pipelineIntakePaused()) {
      throw new ServiceUnavailableException('Pipeline publication is paused.');
    }
    const artifact = await openVerifiedArtifact(
      process.env.PIPELINE_WORKER_ROOT,
      runId,
      run.manifest,
    );
    await artifact.handle.close();
    const incremental = version.graph.incremental;
    const checkpoint = incremental
      ? readPipelineCheckpointCandidate(run.incrementalCandidate)
      : null;
    if (checkpoint) {
      if (checkpoint.sourceStepId !== incremental?.sourceStepId) {
        throw new ConflictException(
          'The source checkpoint does not match this pipeline version.',
        );
      }
      const snapshot = await openVerifiedArtifact(
        process.env.PIPELINE_WORKER_ROOT,
        runId,
        checkpoint.snapshot,
        SOURCE_SNAPSHOT,
      );
      await snapshot.handle.close();
    }
    const outputKind = version.datasetKinds.get(output.datasetId);
    if (outputKind === PipelineDatasetKind.POSTGRES_OUTPUT) {
      const binding = version.postgresBindings.get(output.datasetId);
      const receipt = postgresReceiptFromManifest(run.manifest);
      if (
        !this.postgres ||
        !binding ||
        'sourceSchema' in binding ||
        !receipt ||
        receipt.database !== binding.database ||
        receipt.schema !== binding.schema
      ) {
        throw new ConflictException('PostgreSQL output could not be verified.');
      }
      const pool = await this.postgres.openTarget(
        { actorId, organizationId: version.organizationId },
        binding,
      );
      const verified = await verifyPipelinePostgresReceipt(
        pool,
        runId,
        receipt,
      ).catch(() => false);
      if (!verified)
        throw new ConflictException('PostgreSQL output could not be verified.');
    }

    return this.prisma.$transaction(async (tx) => {
      await this.pipelines.resolveRunnableVersion(
        tx,
        actorId,
        pipelineId,
        run.revision,
      );
      const now = new Date();
      const claimed = await tx.pipelineRun.updateMany({
        where: {
          id: runId,
          pipelineId,
          revision: run.revision,
          requestedBy: actorId,
          status: PipelineRunStatus.SUCCEEDED,
          candidatePrunedAt: null,
          publishedAt: null,
          OR: [
            { candidateExpiresAt: null },
            { candidateExpiresAt: { gt: now } },
          ],
        },
        data: { publishedAt: now },
      });
      if (!claimed.count) {
        const existing = await tx.pipelinePublication.findUnique({
          where: { runId },
          select: publicationFields,
        });
        if (existing) return existing;
        throw new ConflictException(
          'Pipeline candidate expired or is no longer eligible',
        );
      }

      const head = await tx.pipelineDataset.updateMany({
        where: {
          id: output.datasetId,
          kind: outputKind ?? PipelineDatasetKind.PARQUET_OUTPUT,
          ownerId: actorId,
          revokedAt: null,
          publishedRevision: expectedRevision,
          OR: [
            { organizationId: null },
            {
              organization: {
                members: {
                  some: {
                    userId: actorId,
                    role: { not: OrganizationRole.VIEWER },
                  },
                },
              },
            },
          ],
        },
        data: {
          publishedRevision: { increment: 1 },
          activePublicationRevision: expectedRevision + 1,
        },
      });
      if (!head.count) {
        throw new ConflictException(
          'Published output changed or is unavailable. Reload before publishing.',
        );
      }
      if (checkpoint) {
        const where = { pipelineId, revision: run.revision };
        const data = { runId, snapshot: checkpoint.snapshot, updatedAt: now };
        const saved = checkpoint.baseRunId
          ? await tx.pipelineCheckpoint.updateMany({
              where: { ...where, runId: checkpoint.baseRunId },
              data,
            })
          : await tx.pipelineCheckpoint.createMany({
              data: { ...where, ...data },
              skipDuplicates: true,
            });
        if (!saved.count) {
          throw new ConflictException(
            'The source checkpoint changed. Start a new run before publishing.',
          );
        }
      }
      return tx.pipelinePublication.create({
        data: {
          datasetId: output.datasetId,
          revision: expectedRevision + 1,
          runId,
          outputStepId: output.id,
          publishedAt: now,
        },
        select: publicationFields,
      });
    });
  }

  async activate(
    actorId: string,
    datasetId: string,
    revision: number,
    expectedRevision: number,
  ) {
    const access = {
      id: datasetId,
      ownerId: actorId,
      revokedAt: null,
      OR: [
        { organizationId: null },
        {
          organization: {
            members: {
              some: { userId: actorId, role: { not: OrganizationRole.VIEWER } },
            },
          },
        },
      ],
    } satisfies Prisma.PipelineDatasetWhereInput;
    const dataset = await this.prisma.pipelineDataset.findFirst({
      where: access,
    });
    if (!dataset)
      throw new NotFoundException('Published pipeline output not found');
    const before =
      dataset.activePublicationRevision ?? dataset.publishedRevision;
    if (before !== expectedRevision) {
      throw new ConflictException(
        'The published output changed. Reload before activating an earlier version.',
      );
    }
    const selected = await this.read(actorId, datasetId, revision);
    const verified = await openVerifiedArtifact(
      process.env.PIPELINE_WORKER_ROOT,
      selected.runId,
      selected.run.manifest,
    );
    await verified.handle.close();
    if (dataset.kind === PipelineDatasetKind.POSTGRES_OUTPUT) {
      const receipt = postgresReceiptFromManifest(selected.run.manifest);
      const binding =
        dataset.postgresBinding as unknown as PipelinePostgresTargetBinding | null;
      if (
        !this.postgres ||
        !binding ||
        !receipt ||
        binding.database !== receipt.database ||
        binding.schema !== receipt.schema
      ) {
        throw new ConflictException('PostgreSQL output could not be verified.');
      }
      const pool = await this.postgres.openPublishedTarget(
        { actorId, organizationId: dataset.organizationId },
        binding,
      );
      if (
        !(await verifyPipelinePostgresReceipt(
          pool,
          selected.runId,
          receipt,
        ).catch(() => false))
      ) {
        throw new ConflictException('PostgreSQL output could not be verified.');
      }
    }
    if (before === revision) return { activePublicationRevision: revision };
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.pipelineDataset.updateMany({
        where: {
          ...access,
          publishedRevision: dataset.publishedRevision,
          activePublicationRevision: dataset.activePublicationRevision,
        },
        data: { activePublicationRevision: revision },
      });
      if (!changed.count)
        throw new ConflictException(
          'The published output changed. Reload before restoring.',
        );
      await tx.auditLog.create({
        data: {
          action: 'pipeline.publication.activate',
          userId: actorId,
          organizationId: dataset.organizationId,
          details: JSON.stringify({
            datasetId,
            from: before,
            to: revision,
            runId: selected.runId,
          }),
        },
      });
    });
    return { activePublicationRevision: revision };
  }

  async read(actorId: string, datasetId: string, revision?: number) {
    if (revision === undefined) {
      const dataset = await this.prisma.pipelineDataset.findFirst({
        where: { id: datasetId, revokedAt: null, ...visibleResource(actorId) },
        select: { publishedRevision: true, activePublicationRevision: true },
      });
      revision =
        dataset?.activePublicationRevision ?? dataset?.publishedRevision;
      if (!revision)
        throw new NotFoundException('Published pipeline output not found');
    }
    const output = await this.prisma.pipelinePublication.findFirst({
      where: {
        datasetId,
        revision,
        dataset: {
          ...visibleResource(actorId),
          revokedAt: null,
          kind: {
            in: [
              PipelineDatasetKind.PARQUET_OUTPUT,
              PipelineDatasetKind.POSTGRES_OUTPUT,
            ],
          },
        },
      },
      orderBy: { revision: 'desc' },
      select: publicationFields,
    });
    if (!output)
      throw new NotFoundException('Published pipeline output not found');
    return output;
  }

  async preview(actorId: string, datasetId: string, revision: number) {
    const output = await this.read(actorId, datasetId, revision);
    return readPipelinePreview(
      process.env.PIPELINE_WORKER_ROOT,
      output.runId,
      output.outputStepId,
    );
  }

  async rows(
    actorId: string,
    datasetId: string,
    revision: number,
    offset: number,
    limit: number,
  ) {
    const publication = await this.read(actorId, datasetId, revision);
    const dataset = await this.prisma.pipelineDataset.findFirst({
      where: {
        id: datasetId,
        ...visibleResource(actorId),
        revokedAt: null,
        kind: PipelineDatasetKind.POSTGRES_OUTPUT,
      },
      select: { name: true, organizationId: true, postgresBinding: true },
    });
    const receipt = postgresReceiptFromManifest(publication.run.manifest);
    const columns = postgresColumnsFromManifest(publication.run.manifest);
    if (
      !dataset?.postgresBinding ||
      !this.postgres ||
      !receipt ||
      !columns.length
    ) {
      throw new NotFoundException(
        'Published PostgreSQL output is unavailable.',
      );
    }
    const binding =
      dataset.postgresBinding as unknown as PipelinePostgresTargetBinding;
    if (
      receipt.database !== binding.database ||
      receipt.schema !== binding.schema
    ) {
      throw new ConflictException(
        'The published PostgreSQL output has an invalid binding.',
      );
    }
    const pool = await this.postgres.openPublishedTarget(
      { actorId, organizationId: dataset.organizationId },
      binding,
    );
    const rows = await readPipelinePostgresPage(
      pool,
      publication.runId,
      receipt,
      columns,
      offset,
      limit,
    ).catch(() => {
      throw new ConflictException(
        'The published PostgreSQL output could not be read.',
      );
    });
    return {
      datasetId,
      name: dataset.name,
      revision,
      publishedAt: publication.publishedAt,
      columns,
      rows,
      totalRows: receipt.rows,
      offset,
      limit,
      cellTextLimit: 1024,
    };
  }

  async download(actorId: string, datasetId: string, revision: number) {
    const output = await this.read(actorId, datasetId, revision);
    const artifact = await openVerifiedArtifact(
      process.env.PIPELINE_WORKER_ROOT,
      output.runId,
      output.run.manifest,
    );
    const stream = artifact.handle.createReadStream({
      start: 0,
      end: artifact.bytes - 1,
    });
    return new StreamableFile(stream, {
      type: 'application/vnd.apache.parquet',
      length: artifact.bytes,
      disposition:
        'attachment; filename="pipeline-' + output.revision + '.parquet"',
    });
  }
}

function postgresReceiptFromManifest(
  manifest: Prisma.JsonValue,
): PipelinePostgresReceipt | undefined {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    return;
  const receipt = manifest.postgres;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return;
  const { table, database, schema, rows, sha256 } = receipt;
  if (
    typeof table !== 'string' ||
    typeof database !== 'string' ||
    typeof schema !== 'string' ||
    typeof rows !== 'number' ||
    !Number.isSafeInteger(rows) ||
    rows < 0 ||
    typeof sha256 !== 'string' ||
    sha256 !== manifest.sha256
  )
    return;
  return { table, database, schema, rows, sha256 };
}

function postgresColumnsFromManifest(manifest: Prisma.JsonValue) {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    !Array.isArray(manifest.schema)
  ) {
    return [];
  }
  return manifest.schema.flatMap((column) => {
    if (
      column &&
      typeof column === 'object' &&
      !Array.isArray(column) &&
      typeof column.name === 'string' &&
      typeof column.type === 'string'
    ) {
      return [{ name: column.name, type: column.type }];
    }
    return [];
  });
}
