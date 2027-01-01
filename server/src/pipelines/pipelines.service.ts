import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  OrganizationRole,
  Pipeline,
  PipelineDatasetKind,
  Prisma,
} from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import {
  parsePipelineGraph,
  PipelineGraph,
  resolveSourceStep,
} from './pipeline-graph';
import type {
  CreatePipelineDatasetDto,
  CreatePipelineDto,
  SavePipelineDraftDto,
} from './pipelines.dto';
import {
  PipelinePostgresBindings,
  type PipelinePostgresSourceBinding,
  type PipelinePostgresTargetBinding,
} from './pipeline-postgres-bindings';

import {
  comparePipelinePostgresSchema,
  inspectPipelinePostgresSource,
  PipelinePostgresSourceError,
  supportsPipelinePostgresWatermark,
} from './pipeline-postgres-source';
import { readPipelineCheckpoint } from './pipeline-checkpoint';

type Workspace = { ownerId: string; organizationId: string | null };
type PostgresBinding =
  | PipelinePostgresSourceBinding
  | PipelinePostgresTargetBinding;

const publicDatasetFields = {
  id: true,
  name: true,
  kind: true,
  publishedRevision: true,
  activePublicationRevision: true,
  postgresBinding: true,
} satisfies Prisma.PipelineDatasetSelect;

function publicDataset(
  dataset: Prisma.PipelineDatasetGetPayload<{
    select: typeof publicDatasetFields;
  }>,
) {
  const { postgresBinding, ...info } = dataset;
  if (!postgresBinding) return info;
  const binding = postgresBinding as unknown as PostgresBinding;
  return {
    ...info,
    postgres: {
      connectionId: binding.connectionId,
      database: binding.database,
      schema: binding.schema,
      ...('table' in binding ? { table: binding.table } : {}),
    },
  };
}

function postgresEndpoint(
  dto: NonNullable<CreatePipelineDatasetDto['postgres']>,
) {
  const { connectionId, database, schema } = dto;
  if (
    typeof connectionId !== 'string' ||
    !isUUID(connectionId, '4') ||
    typeof database !== 'string' ||
    !database.trim() ||
    Buffer.byteLength(database) > 63 ||
    database.includes('\u0000') ||
    typeof schema !== 'string' ||
    !schema.trim() ||
    Buffer.byteLength(schema) > 63 ||
    schema.includes('\u0000')
  ) {
    throw new BadRequestException(
      'A connection, database and schema are required for a PostgreSQL pipeline dataset.',
    );
  }
  return { connectionId, database, schema };
}

@Injectable()
export class PipelinesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly postgres?: PipelinePostgresBindings,
  ) {}

  list(actorId: string, organizationId: string | null) {
    return this.prisma.pipeline.findMany({
      where: workspaceFilter(actorId, organizationId),
      select: { id: true, name: true, revision: true, updatedAt: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
  }

  async listDatasets(actorId: string, organizationId: string | null) {
    const datasets = await this.prisma.pipelineDataset.findMany({
      where: { ...workspaceFilter(actorId, organizationId), revokedAt: null },
      select: publicDatasetFields,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    return datasets.map(publicDataset);
  }

  async previewSourceSchema(actorId: string, datasetId: string) {
    const dataset = await this.prisma.pipelineDataset.findFirst({
      where: {
        id: datasetId,
        kind: PipelineDatasetKind.POSTGRES_SOURCE,
        revokedAt: null,
        ...visibleResource(actorId),
      },
    });
    const binding =
      dataset?.postgresBinding as unknown as PipelinePostgresSourceBinding | null;
    if (!dataset || !binding?.sourceSchema || !this.postgres) {
      throw new NotFoundException('PostgreSQL pipeline source is unavailable');
    }
    try {
      const pool = await this.postgres.openSource(
        { actorId, organizationId: dataset.organizationId },
        binding,
      );
      const schema = await inspectPipelinePostgresSource(
        pool,
        binding,
        Date.now() + 8_000,
      );
      return {
        ...comparePipelinePostgresSchema(binding.sourceSchema, schema),
        watermarks: schema.columns.flatMap(({ name }) =>
          /^[a-z_][a-z0-9_]{0,62}$/i.test(name) &&
          supportsPipelinePostgresWatermark(schema, name)
            ? [name]
            : [],
        ),
        primaryKey: schema.primaryKey,
      };
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      )
        throw error;
      return {
        compatible: false as const,
        reason:
          error instanceof PipelinePostgresSourceError
            ? error.message
            : 'The PostgreSQL source could not be inspected. Check the table and connection access.',
      };
    }
  }

  async readCheckpoint(actorId: string, pipelineId: string, revision: number) {
    await this.requireOwnedPipeline(this.prisma, actorId, pipelineId);
    const checkpoint = await this.prisma.pipelineCheckpoint.findUnique({
      where: { pipelineId_revision: { pipelineId, revision } },
    });
    if (!checkpoint) return { checkpoint: null };
    const { cursor } = readPipelineCheckpoint(checkpoint.snapshot);
    return {
      checkpoint: {
        runId: checkpoint.runId,
        updatedAt: checkpoint.updatedAt,
        cursor,
      },
    };
  }

  async registerDataset(actorId: string, dto: CreatePipelineDatasetDto) {
    const organizationId = dto.organizationId ?? null;
    const postgresSource = dto.kind === PipelineDatasetKind.POSTGRES_SOURCE;
    const postgresTarget = dto.kind === PipelineDatasetKind.POSTGRES_OUTPUT;
    let binding: PostgresBinding | undefined;
    if (postgresSource || postgresTarget) {
      if (!dto.postgres || !this.postgres) {
        throw new BadRequestException(
          'A supported PostgreSQL dataset binding is required.',
        );
      }
      await this.requireWorkspaceWrite(this.prisma, actorId, organizationId);
      const workspace = { actorId, organizationId };
      const endpoint = postgresEndpoint(dto.postgres);
      if (postgresSource) {
        const { table } = dto.postgres;
        if (
          typeof table !== 'string' ||
          !table.trim() ||
          Buffer.byteLength(table) > 63 ||
          table.includes('\u0000')
        ) {
          throw new BadRequestException('Select a PostgreSQL source table.');
        }
        binding = await this.postgres.bindSource(workspace, {
          ...endpoint,
          table,
        });
      } else {
        binding = await this.postgres.bindTarget(workspace, endpoint);
      }
    } else if (dto.postgres) {
      throw new BadRequestException(
        'A PostgreSQL binding requires a PostgreSQL dataset.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await this.requireWorkspaceWrite(tx, actorId, organizationId);
      const dataset = await tx.pipelineDataset.create({
        data: {
          ownerId: actorId,
          organizationId,
          name: dto.name,
          kind: dto.kind,
          ...(binding ? { postgresBinding: binding } : {}),
        },
        select: publicDatasetFields,
      });
      return publicDataset(dataset);
    });
  }

  revokeDataset(actorId: string, datasetId: string) {
    return this.prisma.$transaction(async (tx) => {
      const dataset = await tx.pipelineDataset.findFirst({
        where: { id: datasetId, ...visibleResource(actorId) },
      });
      if (!dataset) throw new NotFoundException('Pipeline dataset not found');
      await this.requireOwner(tx, actorId, dataset);
      if (dataset.revokedAt) return { id: datasetId, revoked: true };
      const changed = await tx.pipelineDataset.updateMany({
        where: { id: datasetId, ...writableResource(actorId), revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (changed.count === 0) {
        const revoked = await tx.pipelineDataset.count({
          where: {
            id: datasetId,
            ...writableResource(actorId),
            revokedAt: { not: null },
          },
        });
        if (!revoked)
          throw new ForbiddenException('Dataset is no longer writable');
      }
      return { id: datasetId, revoked: true };
    });
  }

  create(actorId: string, dto: CreatePipelineDto) {
    const graph = parsePipelineGraph(dto.graph);
    const workspace = {
      ownerId: actorId,
      organizationId: dto.organizationId ?? null,
    };
    return this.prisma.$transaction(async (tx) => {
      await this.requireWorkspaceWrite(tx, actorId, workspace.organizationId);
      await this.validateDatasets(tx, workspace, graph);
      return tx.pipeline.create({
        data: { ...workspace, name: dto.name, draft: graph },
      });
    });
  }

  findOne(actorId: string, id: string) {
    return this.findVisiblePipeline(this.prisma, actorId, id);
  }

  saveDraft(actorId: string, id: string, dto: SavePipelineDraftDto) {
    const graph = parsePipelineGraph(dto.graph);
    return this.prisma.$transaction(async (tx) => {
      const pipeline = await this.findVisiblePipeline(tx, actorId, id);
      await this.requireOwner(tx, actorId, pipeline);
      await this.validateDatasets(tx, pipeline, graph);
      await this.updateRevision(tx, actorId, id, dto.revision, {
        draft: graph,
        revision: { increment: 1 },
      });
      return tx.pipeline.findUniqueOrThrow({ where: { id } });
    });
  }

  createVersion(actorId: string, id: string, revision: number) {
    return this.prisma.$transaction(async (tx) => {
      const pipeline = await this.findVisiblePipeline(tx, actorId, id);
      await this.requireOwner(tx, actorId, pipeline);
      if (pipeline.revision !== revision)
        throw new ConflictException(
          'Pipeline draft changed. Reload before saving.',
        );
      const graph = parsePipelineGraph(pipeline.draft);
      if (!graph.steps.some((step) => step.kind === 'output')) {
        throw new BadRequestException(
          'Set a pipeline output before saving a version',
        );
      }
      await this.validateDatasets(tx, pipeline, graph);
      // Lock the exact draft revision so another save cannot pass between the read and version creation.
      await this.updateRevision(tx, actorId, id, revision, {
        revision: { increment: 0 },
      });
      return tx.pipelineVersion.upsert({
        where: { pipelineId_revision: { pipelineId: id, revision } },
        create: { pipelineId: id, revision, graph },
        update: {},
      });
    });
  }

  async listVersions(actorId: string, id: string) {
    await this.findVisiblePipeline(this.prisma, actorId, id);
    return this.prisma.pipelineVersion.findMany({
      where: { pipelineId: id, pipeline: visibleResource(actorId) },
      select: { revision: true, createdAt: true },
      orderBy: { revision: 'desc' },
      take: 100,
    });
  }

  async findVersion(actorId: string, id: string, revision: number) {
    if (revision < 1 || revision > 2_147_483_647)
      throw new NotFoundException('Pipeline version not found');
    const version = await this.prisma.pipelineVersion.findFirst({
      where: { pipelineId: id, revision, pipeline: visibleResource(actorId) },
    });
    if (!version) throw new NotFoundException('Pipeline version not found');
    return version;
  }

  async requireOwnedPipeline(
    tx: Prisma.TransactionClient,
    actorId: string,
    id: string,
  ) {
    const pipeline = await this.findVisiblePipeline(tx, actorId, id);
    await this.requireOwner(tx, actorId, pipeline);
    return pipeline;
  }

  async authorizePreview(
    actorId: string,
    pipelineId: string,
    revision: number,
  ) {
    const pipeline = await this.findVisiblePipeline(
      this.prisma,
      actorId,
      pipelineId,
    );
    const version = await this.findVersion(actorId, pipelineId, revision);
    const graph = parsePipelineGraph(version.graph);
    await this.validateDatasets(this.prisma, pipeline, graph);
  }

  async resolveRunnableVersion(
    tx: Prisma.TransactionClient,
    actorId: string,
    pipelineId: string,
    revision: number,
  ) {
    const pipeline = await this.requireOwnedPipeline(tx, actorId, pipelineId);
    const version = await tx.pipelineVersion.findUnique({
      where: { pipelineId_revision: { pipelineId, revision } },
    });
    if (!version) throw new NotFoundException('Pipeline version not found');
    const graph = parsePipelineGraph(version.graph);
    const datasets = await this.validateDatasets(tx, pipeline, graph);
    return {
      graph,
      datasetKinds: new Map([...datasets].map(([id, data]) => [id, data.kind])),
      postgresBindings: new Map(
        [...datasets].flatMap(([id, data]) =>
          data.postgresBinding
            ? [
                [
                  id,
                  data.postgresBinding as unknown as PostgresBinding,
                ] as const,
              ]
            : [],
        ),
      ),
      organizationId: pipeline.organizationId,
    };
  }

  private async validateDatasets(
    tx: Prisma.TransactionClient,
    workspace: Workspace,
    graph: PipelineGraph,
  ) {
    const refs = graph.steps.filter(
      (step) => step.kind === 'source' || step.kind === 'output',
    );
    if (!refs.length)
      return new Map<
        string,
        { kind: PipelineDatasetKind; postgresBinding: Prisma.JsonValue }
      >();

    const datasets = await tx.pipelineDataset.findMany({
      where: {
        id: { in: refs.map((step) => step.datasetId) },
        revokedAt: null,
        ...workspaceFilter(workspace.ownerId, workspace.organizationId),
      },
      select: { id: true, kind: true, postgresBinding: true },
    });
    const byDataset = new Map(datasets.map((dataset) => [dataset.id, dataset]));
    for (const step of refs) {
      const dataset = byDataset.get(step.datasetId);
      const kind = dataset?.kind;
      if (!kind)
        throw new NotFoundException(
          'Pipeline dataset is unavailable in this workspace',
        );
      if (
        (step.kind === 'output') !==
        (kind === PipelineDatasetKind.PARQUET_OUTPUT ||
          kind === PipelineDatasetKind.POSTGRES_OUTPUT)
      ) {
        throw new BadRequestException(
          'Dataset kind does not match the pipeline step',
        );
      }
      if (
        (kind === PipelineDatasetKind.POSTGRES_SOURCE ||
          kind === PipelineDatasetKind.POSTGRES_OUTPUT) &&
        !dataset?.postgresBinding
      ) {
        throw new BadRequestException(
          'The PostgreSQL dataset requires a connection binding.',
        );
      }
    }

    const byId = new Map(graph.steps.map((step) => [step.id, step]));
    if (graph.incremental) {
      const source = byId.get(graph.incremental.sourceStepId);
      const dataset =
        source?.kind === 'source' ? byDataset.get(source.datasetId) : undefined;
      const binding =
        dataset?.postgresBinding as unknown as PipelinePostgresSourceBinding | null;
      if (
        dataset?.kind !== PipelineDatasetKind.POSTGRES_SOURCE ||
        refs.filter(
          (step) => step.kind === 'source' && step.datasetId === dataset.id,
        ).length !== 1 ||
        !binding?.sourceSchema ||
        !supportsPipelinePostgresWatermark(
          binding.sourceSchema,
          graph.incremental.watermarkColumn,
        )
      ) {
        throw new BadRequestException(
          'Incremental sources need a non-null TIMESTAMPTZ watermark and integer or UUID primary keys.',
        );
      }
    }

    for (const step of graph.steps) {
      if (step.kind !== 'filter') continue;
      const source = resolveSourceStep(step, byId);
      if (
        byDataset.get(source.datasetId)?.kind !==
        PipelineDatasetKind.SAMPLE_ORDERS
      ) {
        throw new BadRequestException(
          'Cancelled-order filter requires an orders dataset',
        );
      }
    }
    return byDataset;
  }

  private async findVisiblePipeline(
    tx: Prisma.TransactionClient,
    actorId: string,
    id: string,
  ): Promise<Pipeline> {
    const pipeline = await tx.pipeline.findFirst({
      where: { id, ...visibleResource(actorId) },
    });
    if (!pipeline) throw new NotFoundException('Pipeline not found');
    return pipeline;
  }

  private async requireOwner(
    tx: Prisma.TransactionClient,
    actorId: string,
    workspace: Workspace,
  ) {
    if (workspace.ownerId !== actorId)
      throw new ForbiddenException(
        'Pipeline resource is read-only for this member',
      );
    await this.requireWorkspaceWrite(tx, actorId, workspace.organizationId);
  }

  private async requireWorkspaceWrite(
    tx: Prisma.TransactionClient,
    actorId: string,
    organizationId: string | null,
  ) {
    if (!organizationId) return;
    const membership = await tx.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId: actorId } },
      select: { role: true },
    });
    if (!membership || membership.role === OrganizationRole.VIEWER) {
      throw new ForbiddenException(
        'This workspace does not allow pipeline writes',
      );
    }
  }

  private async updateRevision(
    tx: Prisma.TransactionClient,
    actorId: string,
    id: string,
    revision: number,
    data: Prisma.PipelineUpdateManyMutationInput,
  ) {
    const result = await tx.pipeline.updateMany({
      where: { id, revision, ...writableResource(actorId) },
      data,
    });
    if (result.count !== 1)
      throw new ConflictException(
        'Pipeline draft changed. Reload before saving.',
      );
  }
}

function workspaceFilter(actorId: string, organizationId: string | null) {
  if (!organizationId) return { ownerId: actorId, organizationId: null };
  return {
    organizationId,
    organization: { members: { some: { userId: actorId } } },
  };
}

export function visibleResource(actorId: string) {
  return {
    OR: [
      { ownerId: actorId, organizationId: null },
      { organization: { members: { some: { userId: actorId } } } },
    ],
  };
}

function writableResource(actorId: string) {
  return {
    ownerId: actorId,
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
  };
}
