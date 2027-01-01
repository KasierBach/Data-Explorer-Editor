import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { PipelineDatasetKind } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { closeE2eApp, createE2eApp } from './e2e-app';

const root = '/api/pipelines';
const emptyGraph: { format: number; steps: object[] } = {
  format: 1,
  steps: [],
};
const makeGraph = (
  sourceId: string,
  destinationId: string,
  equals = false,
) => ({
  format: 1,
  steps: [
    { id: 'orders', kind: 'source', datasetId: sourceId },
    { id: 'filter', kind: 'filter', input: 'orders', equals },
    { id: 'result', kind: 'output', input: 'filter', datasetId: destinationId },
  ],
});

describe('Pipelines metadata on PostgreSQL', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let organizationId: string;
  let owner: { id: string; token: string };
  let viewer: { id: string; token: string };
  let outsider: { id: string; token: string };
  const ownedUserIds: string[] = [];

  function api(token: string) {
    const agent = request(app.getHttpServer());
    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Requested-With': 'XMLHttpRequest',
    };
    return {
      get: (path: string) => agent.get(path).set(headers),
      post: (path: string) => agent.post(path).set(headers),
      put: (path: string) => agent.put(path).set(headers),
      delete: (path: string) => agent.delete(path).set(headers),
    };
  }

  async function createActor() {
    const user = await prisma.user.create({
      data: {
        email: `pipelines-${randomUUID()}@example.test`,
        isOnboarded: true,
        isEmailVerified: true,
      },
    });
    ownedUserIds.push(user.id);
    return {
      id: user.id,
      token: app.get(JwtService).sign({
        sub: user.id,
        email: user.email,
        role: 'user',
        type: 'access',
      }),
    };
  }

  async function register(
    kind: PipelineDatasetKind,
    scope?: string,
    actor = owner,
  ) {
    const response = await api(actor.token)
      .post(`${root}/datasets`)
      .send({ name: kind, kind, organizationId: scope })
      .expect(201);
    const dataset: { id: string; name: string; kind: PipelineDatasetKind } =
      response.body.data;
    return dataset;
  }

  async function create(graph = emptyGraph, scope?: string) {
    const response = await api(owner.token)
      .post(root)
      .send({ name: 'Synthetic sales', graph, organizationId: scope })
      .expect(201);
    const pipeline: { id: string; revision: number } = response.body.data;
    return pipeline;
  }

  beforeAll(async () => {
    app = await createE2eApp();
    prisma = app.get(PrismaService);
    [owner, viewer, outsider] = await Promise.all([
      createActor(),
      createActor(),
      createActor(),
    ]);
    const organization = await prisma.organization.create({
      data: {
        name: 'Synthetic pipeline workspace',
        slug: `pipelines-${randomUUID()}`,
        members: {
          create: [
            { userId: owner.id, role: 'OWNER' },
            { userId: viewer.id, role: 'VIEWER' },
          ],
        },
      },
    });
    organizationId = organization.id;
  }, 30_000);

  afterAll(async () => {
    if (!app) return;
    try {
      if (organizationId)
        await prisma.organization.delete({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: ownedUserIds } } });
    } finally {
      await closeE2eApp(app);
    }
  });

  it('creates and restores a personal draft with typed datasets', async () => {
    await request(app.getHttpServer()).get(root).expect(401);
    const [source, destination] = await Promise.all([
      register('SAMPLE_ORDERS'),
      register('PARQUET_OUTPUT'),
    ]);
    const graph = makeGraph(source.id, destination.id);
    const pipeline = await create(graph);

    const details = await api(owner.token)
      .get(`${root}/${pipeline.id}`)
      .expect(200);
    expect(details.body.data).toMatchObject({
      revision: 1,
      draft: graph,
      organizationId: null,
    });
    const datasets = await api(owner.token).get(`${root}/datasets`).expect(200);
    expect(datasets.body.data).toEqual(
      expect.arrayContaining([source, destination]),
    );
    await api(viewer.token).get(`${root}/${pipeline.id}`).expect(404);
  });

  it('allows a workspace reader to read and refuses their writes and outsider access', async () => {
    const [source, destination] = await Promise.all([
      register('SAMPLE_ORDERS', organizationId),
      register('PARQUET_OUTPUT', organizationId),
    ]);
    const graph = makeGraph(source.id, destination.id);
    const pipeline = await create(graph, organizationId);
    await api(owner.token)
      .post(`${root}/${pipeline.id}/versions`)
      .send({ revision: 1 })
      .expect(201);

    await api(viewer.token)
      .get(`${root}/${pipeline.id}/versions/1`)
      .expect(200);
    await api(viewer.token)
      .put(`${root}/${pipeline.id}/draft`)
      .send({ revision: 1, graph })
      .expect(403);
    await api(viewer.token).delete(`${root}/datasets/${source.id}`).expect(403);
    await api(viewer.token)
      .post(root)
      .send({ name: 'Unauthorized draft', organizationId, graph })
      .expect(403);
    await api(outsider.token)
      .get(`${root}/${pipeline.id}/versions/1`)
      .expect(404);
    const outsiderList = await api(outsider.token)
      .get(root)
      .query({ organizationId })
      .expect(200);
    expect(outsiderList.body.data).toEqual([]);
    expect(
      await prisma.pipelineVersion.count({
        where: { pipelineId: pipeline.id },
      }),
    ).toBe(1);
  });

  it('keeps the winning draft and freezes a version when two tabs race', async () => {
    const [source, destination] = await Promise.all([
      register('SAMPLE_ORDERS'),
      register('PARQUET_OUTPUT'),
    ]);
    const graph = makeGraph(source.id, destination.id);
    const pipeline = await create(graph);
    await api(owner.token)
      .post(`${root}/${pipeline.id}/versions`)
      .send({ revision: 1 })
      .expect(201);

    const path = `${root}/${pipeline.id}/draft`;
    const concurrent = await Promise.all([
      api(owner.token)
        .put(path)
        .send({
          revision: 1,
          graph: makeGraph(source.id, destination.id, true),
        }),
      api(owner.token).put(path).send({ revision: 1, graph: emptyGraph }),
    ]);
    expect(concurrent.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const winner = concurrent.find((response) => response.status === 200);
    expect(winner?.body.data.revision).toBe(2);
    const details = await api(owner.token)
      .get(`${root}/${pipeline.id}`)
      .expect(200);
    expect(details.body.data.draft).toEqual(winner?.body.data.draft);

    await api(owner.token)
      .post(`${root}/${pipeline.id}/versions`)
      .send({ revision: 1 })
      .expect(409);
    const version = await api(owner.token)
      .get(`${root}/${pipeline.id}/versions/1`)
      .expect(200);
    expect(version.body.data.graph).toEqual(graph);
  });

  it('keeps one version when a version request is repeated concurrently', async () => {
    const [source, destination] = await Promise.all([
      register('SAMPLE_ORDERS'),
      register('PARQUET_OUTPUT'),
    ]);
    const pipeline = await create(makeGraph(source.id, destination.id));
    const path = `${root}/${pipeline.id}/versions`;
    const results = await Promise.all([
      api(owner.token).post(path).send({ revision: 1 }).expect(201),
      api(owner.token).post(path).send({ revision: 1 }).expect(201),
    ]);
    expect(results[0].body.data).toEqual(results[1].body.data);
    const history = await api(owner.token).get(path).expect(200);
    expect(history.body.data).toHaveLength(1);
  });

  it('rejects foreign, revoked and incompatible datasets without changing the draft', async () => {
    const [source, otherSource, wrongKind, destination] = await Promise.all([
      register('SAMPLE_ORDERS'),
      register('SAMPLE_ORDERS', undefined, outsider),
      register('SAMPLE_PRODUCTS'),
      register('PARQUET_OUTPUT'),
    ]);
    const graph = makeGraph(source.id, destination.id);
    const pipeline = await create(graph);
    const path = `${root}/${pipeline.id}/draft`;
    await api(owner.token)
      .put(path)
      .send({ revision: 1, graph: makeGraph(otherSource.id, destination.id) })
      .expect(404);
    await api(owner.token)
      .put(path)
      .send({ revision: 1, graph: makeGraph(wrongKind.id, destination.id) })
      .expect(400);
    await api(owner.token)
      .put(path)
      .send({ revision: 1, graph: makeGraph(source.id, source.id) })
      .expect(400);
    await api(owner.token).delete(`${root}/datasets/${source.id}`).expect(200);
    await api(owner.token)
      .post(`${root}/${pipeline.id}/versions`)
      .send({ revision: 1 })
      .expect(404);
    expect(
      await prisma.pipeline.findUniqueOrThrow({ where: { id: pipeline.id } }),
    ).toMatchObject({ revision: 1, draft: graph });
    expect(
      await prisma.pipelineVersion.count({
        where: { pipelineId: pipeline.id },
      }),
    ).toBe(0);
  });

  it('rejects invalid versions, raw paths and malformed graph steps at the HTTP boundary', async () => {
    const pipeline = await create();
    await api(owner.token)
      .post(`${root}/datasets`)
      .send({
        name: 'Raw pathname',
        kind: 'SAMPLE_ORDERS',
        path: '../orders.parquet',
      })
      .expect(400);
    await api(owner.token)
      .put(`${root}/${pipeline.id}/draft`)
      .send({
        revision: 1,
        graph: {
          format: 1,
          steps: [{ id: 'a', kind: 'filter', input: 'a', equals: true }],
        },
      })
      .expect(400);
    await api(owner.token)
      .post(`${root}/${pipeline.id}/versions`)
      .send({ revision: 1 })
      .expect(400);
    await api(owner.token)
      .get(`${root}/${pipeline.id}/versions/9999999999`)
      .expect(404);
  });
});
