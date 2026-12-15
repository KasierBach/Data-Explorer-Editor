import {
  type ExecutionContext,
  type INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { PipelineRunsController } from './pipeline-runs.controller';
import { PipelineRunsService } from './pipeline-runs.service';
import { PipelinesController } from './pipelines.controller';
import { PipelinesService } from './pipelines.service';

const owner = randomUUID();
const organizationId = randomUUID();
const pipelineId = randomUUID();
const sourceId = randomUUID();
const destinationId = randomUUID();
const graph = {
  format: 1,
  steps: [
    { id: 'source', kind: 'source', datasetId: sourceId },
    { id: 'filter', kind: 'filter', input: 'source', equals: false },
    { id: 'output', kind: 'output', input: 'filter', datasetId: destinationId },
  ],
};
const draft = {
  id: pipelineId,
  ownerId: owner,
  organizationId: null,
  revision: 1,
  draft: graph,
};
const version = { pipelineId, revision: 1, graph };
const dataset = {
  id: sourceId,
  ownerId: owner,
  organizationId: null,
  revokedAt: null,
};
const path = '/pipelines';

describe('Pipelines HTTP contract and metadata guards', () => {
  let app: INestApplication;
  let service: PipelinesService;
  let prisma: PrismaService;
  const db = {
    pipeline: {
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      updateMany: jest.fn(),
    },
    pipelineVersion: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
    pipelineDataset: {
      count: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    organizationMember: { findUnique: jest.fn() },
  };
  const runs = { start: jest.fn(), get: jest.fn(), cancel: jest.fn() };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [PipelinesController, PipelineRunsController],
      providers: [
        PipelinesService,
        {
          provide: PrismaService,
          useValue: {
            ...db,
            $transaction: (fn: (tx: typeof db) => Promise<unknown>) => fn(db),
          },
        },
        { provide: PipelineRunsService, useValue: runs },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context
            .switchToHttp()
            .getRequest<{ user: { id: string } }>();
          req.user = { id: owner };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    service = module.get(PipelinesService);
    prisma = module.get(PrismaService);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    db.pipeline.create.mockResolvedValue(draft);
    db.pipeline.findFirst.mockResolvedValue(draft);
    db.pipeline.findUniqueOrThrow.mockResolvedValue({ ...draft, revision: 2 });
    db.pipeline.updateMany.mockResolvedValue({ count: 1 });
    db.pipelineVersion.upsert.mockResolvedValue(version);
    db.pipelineDataset.findMany.mockResolvedValue([
      { id: sourceId, kind: 'SAMPLE_ORDERS' },
      { id: destinationId, kind: 'PARQUET_OUTPUT' },
    ]);
    db.pipelineDataset.findFirst.mockResolvedValue(dataset);
    db.pipelineDataset.updateMany.mockResolvedValue({ count: 1 });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const api = () => request(app.getHttpServer());

  it('uses the requested workspace for lists and project details', async () => {
    db.pipeline.findMany.mockResolvedValue([draft]);
    db.pipelineVersion.findMany.mockResolvedValue([{ revision: 1 }]);
    db.pipelineVersion.findFirst.mockResolvedValue(version);
    await api().get(path).expect(200);
    expect(db.pipeline.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { ownerId: owner, organizationId: null },
      }),
    );
    await api().get(path).query({ organizationId }).expect(200);
    expect(db.pipeline.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          organization: { members: { some: { userId: owner } } },
        },
      }),
    );
    await api().get(`${path}/datasets`).expect(200);
    await api().get(`${path}/${pipelineId}`).expect(200);
    await api().get(`${path}/${pipelineId}/versions`).expect(200);
    await api().get(`${path}/${pipelineId}/versions/1`).expect(200);
    await api().get(`${path}/${pipelineId}/versions/0`).expect(404);
    db.pipelineVersion.findFirst.mockResolvedValueOnce(null);
    await api().get(`${path}/${pipelineId}/versions/1`).expect(404);
    db.pipeline.findFirst.mockResolvedValueOnce(null);
    await api().get(`${path}/${pipelineId}`).expect(404);
  });

  it('normalizes names, denies a viewer write and gates dataset registration by kind', async () => {
    const name = 'Synthetic report';
    await api()
      .post(path)
      .send({ name: ` ${name} `, graph })
      .expect(201);
    expect(db.pipeline.create).toHaveBeenCalledWith({
      data: { name, draft: graph, ownerId: owner, organizationId: null },
    });
    await api().post(path).send({ name: '  ', graph }).expect(400);
    db.organizationMember.findUnique.mockResolvedValueOnce({ role: 'VIEWER' });
    await api().post(path).send({ name, graph, organizationId }).expect(403);
    await api()
      .post(`${path}/datasets`)
      .send({ name, kind: 'RAW_FILE' })
      .expect(400);
    db.organizationMember.findUnique.mockResolvedValueOnce({ role: 'MEMBER' });
    db.pipelineDataset.create.mockResolvedValue({ id: sourceId });
    await api()
      .post(`${path}/datasets`)
      .send({ name: ` ${name} `, kind: 'SAMPLE_ORDERS', organizationId })
      .expect(201);
    expect(db.pipelineDataset.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { name, ownerId: owner, kind: 'SAMPLE_ORDERS', organizationId },
      }),
    );
  });

  it('uses the atomic revision write and refuses an invalid transition or lost race', async () => {
    const url = `${path}/${pipelineId}/draft`;
    await api()
      .put(url)
      .send({ revision: 1, graph: { format: 1, steps: [] } })
      .expect(200);
    expect(db.pipeline.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { draft: { format: 1, steps: [] }, revision: { increment: 1 } },
      }),
    );
    db.pipeline.updateMany.mockResolvedValueOnce({ count: 0 });
    await api().put(url).send({ revision: 1, graph }).expect(409);
    db.pipelineDataset.findMany.mockResolvedValueOnce([]);
    await api().put(url).send({ revision: 1, graph }).expect(404);
    db.pipelineDataset.findMany.mockResolvedValueOnce([
      { id: sourceId, kind: 'SAMPLE_PRODUCTS' },
      { id: destinationId, kind: 'PARQUET_OUTPUT' },
    ]);
    await api().put(url).send({ revision: 1, graph }).expect(400);
    db.pipelineDataset.findMany.mockResolvedValueOnce([
      { id: sourceId, kind: 'SAMPLE_ORDERS' },
      { id: destinationId, kind: 'SAMPLE_PRODUCTS' },
    ]);
    await api().put(url).send({ revision: 1, graph }).expect(400);
  });

  it('freezes the exact draft revision and rejects incomplete or guessed future versions', async () => {
    const url = `${path}/${pipelineId}/versions`;
    await api().post(url).send({ revision: 1 }).expect(201);
    expect(db.pipelineVersion.upsert).toHaveBeenCalledWith({
      where: { pipelineId_revision: { pipelineId, revision: 1 } },
      create: version,
      update: {},
    });
    await api().post(url).send({ revision: 2 }).expect(409);
    db.pipeline.findFirst.mockResolvedValueOnce({
      ...draft,
      draft: { format: 1, steps: [] },
    });
    await api().post(url).send({ revision: 1 }).expect(400);
    db.pipelineVersion.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(version);
    await expect(
      service.resolveRunnableVersion(prisma, owner, pipelineId, 1),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.resolveRunnableVersion(prisma, owner, pipelineId, 1),
    ).resolves.toMatchObject({ graph });
  });

  it('revokes a dataset idempotently and confirms a concurrent revoke before returning success', async () => {
    const url = `${path}/datasets/${sourceId}`;
    await api().delete(url).expect(200);
    db.pipelineDataset.findFirst.mockResolvedValueOnce({
      ...dataset,
      revokedAt: new Date(),
    });
    await api().delete(url).expect(200);
    db.pipelineDataset.updateMany.mockResolvedValue({ count: 0 });
    db.pipelineDataset.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await api().delete(url).expect(200);
    await api().delete(url).expect(403);
    db.pipelineDataset.findFirst
      .mockResolvedValueOnce({ ...dataset, ownerId: 'other' })
      .mockResolvedValueOnce(null);
    await api().delete(url).expect(403);
    await api().delete(url).expect(404);
  });

  it('validates run parameters before dispatch and forwards the actor for read and cancel', async () => {
    const runId = randomUUID();
    const runsUrl = `${path}/${pipelineId}/runs`;
    const run = { id: runId, status: 'QUEUED' };
    runs.start.mockResolvedValue(run);
    runs.get.mockResolvedValue(run);
    runs.cancel.mockResolvedValue({ ...run, status: 'CANCELLED' });
    await api()
      .post(runsUrl)
      .send({ revision: 1, idempotencyKey: 'unsafe key' })
      .expect(400);
    expect(runs.start).not.toHaveBeenCalled();
    await api()
      .post(runsUrl)
      .send({ revision: 1, idempotencyKey: 'valid-key' })
      .expect(201);
    expect(runs.start).toHaveBeenCalledWith(owner, pipelineId, 1, 'valid-key');
    await api().get(`${runsUrl}/${runId}`).expect(200);
    expect(runs.get).toHaveBeenCalledWith(owner, pipelineId, runId);
    await api().post(`${runsUrl}/${runId}/cancel`).expect(201);
    expect(runs.cancel).toHaveBeenCalledWith(owner, pipelineId, runId);
  });
});
