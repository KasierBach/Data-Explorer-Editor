import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { PipelineRunStatus } from '@prisma/client';
import { PipelineRunsService } from '../src/pipelines/pipeline-runs.service';
import { PipelineSchedulesService } from '../src/pipelines/pipeline-schedule.service';
import { PipelinesService } from '../src/pipelines/pipelines.service';
import { encryptAttribute } from '../src/utils/crypto.util';
import { closeE2eApp, createE2eApp } from './e2e-app';

const exec = promisify(execFile);
const entry = resolve(
  __dirname,
  '../dist/src/pipelines/pipeline-worker.main.js',
);
const workerRoot = resolve(__dirname, '../workers/pipelines');
const base = '/api/pipelines';
const source = {
  host: '127.0.0.1',
  port: 15433,
  database: 'data_explorer_pipeline_source',
  schema: 'fixture_input',
  user: 'pipeline_reader',
  password: 'pipeline-reader-fixture',
};
const target = {
  host: '127.0.0.1',
  port: 15434,
  database: 'data_explorer_pipeline_target',
  schema: 'fixture_output',
  user: 'pipeline_writer',
  password: 'pipeline-writer-fixture',
};
const sourceAdmin = new Pool({
  ...source,
  user: 'e2e',
  password: 'e2e-local-only',
  connectionTimeoutMillis: 3_000,
});
const targetAdmin = new Pool({
  ...target,
  user: 'e2e',
  password: 'e2e-local-only',
  connectionTimeoutMillis: 3_000,
});
const output = new Pool({ ...target, connectionTimeoutMillis: 3_000 });
const oldWorkerRoot = process.env.PIPELINE_WORKER_ROOT;

describe('PostgreSQL Pipelines with the native worker', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let root: string;
  let tempRoot: string;
  let ownerId: string;
  let token: string;
  let worker: ChildProcess | undefined;
  let workerClosed: Promise<void> | undefined;
  let workerError = '';
  const incrementalTable = `incremental_orders_${randomUUID().replaceAll('-', '')}`;
  const incrementalFixture = `fixture_input."${incrementalTable}"`;
  let incrementalFixtureCreated = false;

  const api = () => {
    const server = request(app.getHttpServer());
    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Requested-With': 'XMLHttpRequest',
    };
    return {
      get: (path: string) => server.get(path).set(headers),
      post: (path: string) => server.post(path).set(headers),
    };
  };

  const registerConnection = (
    config: typeof source,
    readOnly: boolean,
    name: string,
  ) =>
    prisma.connection.create({
      data: {
        userId: ownerId,
        name,
        type: 'postgres',
        host: config.host,
        port: config.port,
        database: config.database,
        username: config.user,
        password: encryptAttribute(config.password),
        readOnly,
        allowQueryExecution: true,
      },
    });

  async function waitForFixtureRun(pipelineId: string, runId: string) {
    const until = Date.now() + 23_000;
    while (Date.now() < until) {
      const current = await prisma.pipelineRun.findUnique({
        where: { id: runId },
        select: { status: true },
      });
      if (
        current &&
        ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(current.status)
      ) {
        const response = await api()
          .get(`${base}/${pipelineId}/runs/${runId}`)
          .expect(200);
        return response.body.data;
      }
      if (worker?.exitCode !== null) throw new Error(workerError);
      await new Promise((done) => setTimeout(done, 250));
    }
    throw new Error('Worker did not terminate for the fixture. ' + workerError);
  }

  beforeAll(async () => {
    expect(
      (await sourceAdmin.query('SELECT current_database() AS name')).rows[0]
        .name,
    ).toBe(source.database);
    expect(
      (await targetAdmin.query('SELECT current_database() AS name')).rows[0]
        .name,
    ).toBe(target.database);
    tempRoot = await realpath(tmpdir());
    root = await mkdtemp(join(tempRoot, 'data-explorer-pl08-api-'));
    process.env.PIPELINE_WORKER_ROOT = root;
    await exec(
      process.execPath,
      [join(workerRoot, 'prepare-samples.cjs'), root],
      { windowsHide: true, timeout: 10_000 },
    );
    app = await createE2eApp();
    prisma = app.get(PrismaService);
    const user = await prisma.user.create({
      data: {
        email: `pipeline-pg-${randomUUID()}@example.test`,
        isOnboarded: true,
        isEmailVerified: true,
      },
    });
    ownerId = user.id;
    token = app
      .get(JwtService)
      .sign({ sub: user.id, email: user.email, role: 'user', type: 'access' });
    worker = spawn(process.execPath, [entry], {
      env: { ...process.env, PIPELINE_WORKER_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    workerClosed = new Promise((done) => worker?.once('close', () => done()));
    worker.stdout?.resume();
    worker.stderr?.setEncoding('utf8').on('data', (line: string) => {
      workerError = (workerError + line).slice(-2048);
    });
  }, 30_000);

  afterAll(async () => {
    if (worker?.exitCode === null) worker.kill();
    await workerClosed;
    try {
      if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
      if (incrementalFixtureCreated) {
        await sourceAdmin.query(`DROP TABLE ${incrementalFixture}`);
      }
    } finally {
      if (oldWorkerRoot === undefined) delete process.env.PIPELINE_WORKER_ROOT;
      else process.env.PIPELINE_WORKER_ROOT = oldWorkerRoot;
      if (app) await closeE2eApp(app);
      await Promise.allSettled([
        sourceAdmin.end(),
        targetAdmin.end(),
        output.end(),
      ]);
      if (root && dirname(root) === tempRoot)
        await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('T41-T42 publishes the exact joined PostgreSQL/Parquet result and keeps it through source and target faults', async () => {
    const read = await registerConnection(
      source,
      true,
      'Synthetic PostgreSQL orders',
    );
    const write = await registerConnection(
      target,
      false,
      'Synthetic analytics',
    );
    const input = await api()
      .post(`${base}/datasets`)
      .send({
        kind: 'POSTGRES_SOURCE',
        name: 'Orders from PostgreSQL',
        postgres: {
          connectionId: read.id,
          database: source.database,
          schema: source.schema,
          table: 'orders',
        },
      })
      .expect(201);
    const ref = await api()
      .post(`${base}/datasets`)
      .send({ kind: 'SAMPLE_PRODUCTS', name: 'Synthetic products' })
      .expect(201);
    const destination = await api()
      .post(`${base}/datasets`)
      .send({
        kind: 'POSTGRES_OUTPUT',
        name: 'Analytics grouped orders',
        postgres: {
          connectionId: write.id,
          database: target.database,
          schema: target.schema,
        },
      })
      .expect(201);
    expect(input.body.data.postgres).toEqual({
      connectionId: read.id,
      database: source.database,
      schema: source.schema,
      table: 'orders',
    });
    const inputId = input.body.data.id as string;
    const outputId = destination.body.data.id as string;
    const saved = await api()
      .post(base)
      .send({
        name: 'PostgreSQL and Parquet orders',
        graph: {
          format: 1,
          steps: [
            { id: 'orders', kind: 'source', datasetId: inputId },
            { id: 'products', kind: 'source', datasetId: ref.body.data.id },
            {
              id: 'active',
              kind: 'where',
              input: 'orders',
              column: 'cancelled',
              op: 'eq',
              value: false,
            },
            {
              id: 'join',
              kind: 'join',
              input: 'active',
              right: 'products',
              leftKey: 'product_id',
              rightKey: 'product_id',
              mode: 'left',
              cardinality: 'many-to-one',
              columns: [{ column: 'name', as: 'product' }],
            },
            {
              id: 'grouped',
              kind: 'aggregate',
              input: 'join',
              groupBy: ['product'],
              metrics: [
                { op: 'sum', column: 'amount', as: 'total' },
                { op: 'count', as: 'orders' },
              ],
            },
            {
              id: 'output',
              kind: 'output',
              input: 'grouped',
              datasetId: outputId,
            },
          ],
        },
      })
      .expect(201);
    const url = `${base}/${saved.body.data.id}`;
    await api().post(`${url}/versions`).send({ revision: 1 }).expect(201);

    const enqueue = async () => {
      const response = await api()
        .post(`${url}/runs`)
        .send({ revision: 1, idempotencyKey: randomUUID() })
        .expect(201);
      const id = response.body.data.id as string;
      const limit = Date.now() + 24_000;
      while (Date.now() < limit) {
        const latest = await api().get(`${url}/runs/${id}`).expect(200);
        if (['SUCCEEDED', 'FAILED'].includes(latest.body.data.status))
          return latest.body.data;
        if (worker?.exitCode !== null)
          throw new Error(`Pipeline worker exited. ${workerError}`);
        await new Promise((done) => setTimeout(done, 250));
      }
      throw new Error(`The PostgreSQL pipeline did not finish. ${workerError}`);
    };

    const first = await enqueue();
    expect({
      status: first.status,
      errorCode: first.errorCode,
      failedStepId: first.failedStepId,
      workerError,
    }).toEqual({
      status: 'SUCCEEDED',
      errorCode: null,
      failedStepId: null,
      workerError: '',
    });
    expect(first).toMatchObject({
      status: 'SUCCEEDED',
      manifest: {
        rows: 2,
        postgres: { database: target.database, schema: target.schema },
      },
    });
    const table = first.manifest.postgres.table as string;
    expect(table).toMatch(/^pl_[a-f0-9]{32}$/);
    const data = await output.query(
      `SELECT product, total::text, orders::text FROM fixture_output."${table}" ORDER BY product NULLS LAST`,
    );
    expect(data.rows).toEqual([
      { product: 'Desk', total: '1840000.00', orders: '2' },
      { product: null, total: '90071992547409.93', orders: '1' },
    ]);
    await api()
      .post(`${url}/runs/${first.id}/publish`)
      .send({ expectedRevision: 0 })
      .expect(201);
    const listing = `${base}/datasets/${outputId}/publications`;
    expect((await api().get(listing).expect(200)).body.data).toMatchObject({
      revision: 1,
      runId: first.id,
    });
    const firstPage = await api()
      .get(`${listing}/1/rows?offset=0&limit=1`)
      .expect(200);
    const secondPage = await api()
      .get(`${listing}/1/rows?offset=1&limit=1`)
      .expect(200);
    expect(firstPage.body.data).toMatchObject({
      revision: 1,
      totalRows: 2,
      offset: 0,
      limit: 1,
    });
    expect(secondPage.body.data).toMatchObject({
      revision: 1,
      totalRows: 2,
      offset: 1,
      limit: 1,
    });
    expect([...firstPage.body.data.rows, ...secondPage.body.data.rows]).toEqual(
      expect.arrayContaining([
        ['Desk', '1840000.00', '2'],
        [null, '90071992547409.93', '1'],
      ]),
    );
    const outsider = await prisma.user.create({
      data: {
        email: `pipeline-pg-outsider-${randomUUID()}@example.test`,
        isOnboarded: true,
        isEmailVerified: true,
      },
    });
    try {
      const outsiderToken = app.get(JwtService).sign({
        sub: outsider.id,
        email: outsider.email,
        role: 'user',
        type: 'access',
      });
      await request(app.getHttpServer())
        .get(`${listing}/1/rows?offset=0&limit=1`)
        .set('Authorization', `Bearer ${outsiderToken}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .expect(404);
    } finally {
      await prisma.user.delete({ where: { id: outsider.id } });
    }

    await sourceAdmin.query(
      'ALTER TABLE fixture_input.orders RENAME TO renamed_orders',
    );
    try {
      expect(await enqueue()).toMatchObject({
        status: 'FAILED',
        errorCode: 'INPUT_UNAVAILABLE',
      });
    } finally {
      await sourceAdmin.query(
        'ALTER TABLE fixture_input.renamed_orders RENAME TO orders',
      );
    }
    await sourceAdmin.query(
      'REVOKE SELECT ON TABLE fixture_input.orders FROM pipeline_reader',
    );
    try {
      expect(await enqueue()).toMatchObject({
        status: 'FAILED',
        errorCode: 'INPUT_UNAVAILABLE',
      });
      await api().get(`${listing}/1/rows?offset=0&limit=1`).expect(200);
    } finally {
      await sourceAdmin.query(
        'GRANT SELECT ON TABLE fixture_input.orders TO pipeline_reader',
      );
    }
    await targetAdmin.query(
      'REVOKE CREATE ON SCHEMA fixture_output FROM pipeline_writer',
    );
    try {
      expect(await enqueue()).toMatchObject({
        status: 'FAILED',
        errorCode: 'POSTGRES_TARGET_FAILED',
      });
      await api().get(`${listing}/1/preview`).expect(200);
      expect(
        (await api().get(`${listing}/1/rows?offset=0&limit=1`).expect(200)).body
          .data,
      ).toEqual(firstPage.body.data);
      expect((await api().get(listing).expect(200)).body.data).toMatchObject({
        revision: 1,
        runId: first.id,
      });
    } finally {
      await targetAdmin.query(
        'GRANT CREATE ON SCHEMA fixture_output TO pipeline_writer',
      );
    }
  }, 80_000);

  it('PL-09 advances one exact checkpoint only when incremental results are published', async () => {
    await sourceAdmin.query(
      `CREATE TABLE ${incrementalFixture} (LIKE fixture_input.incremental_orders INCLUDING ALL)`,
    );
    incrementalFixtureCreated = true;
    await sourceAdmin.query(
      `INSERT INTO ${incrementalFixture} SELECT * FROM fixture_input.incremental_orders`,
    );
    await sourceAdmin.query(
      `GRANT SELECT ON ${incrementalFixture} TO pipeline_reader`,
    );
    const read = await registerConnection(
      source,
      true,
      'Incremental PostgreSQL',
    );
    const write = await registerConnection(
      target,
      false,
      'Incremental analytics',
    );
    const dataset = async (kind: string, name: string, postgres?: object) =>
      (
        await api()
          .post(`${base}/datasets`)
          .send({ kind, name, postgres })
          .expect(201)
      ).body.data.id as string;
    const sourceId = await dataset('POSTGRES_SOURCE', 'Incremental orders', {
      connectionId: read.id,
      database: source.database,
      schema: source.schema,
      table: incrementalTable,
    });
    const productsId = await dataset('SAMPLE_PRODUCTS', 'Product labels');
    const destinationId = await dataset(
      'POSTGRES_OUTPUT',
      'Incremental totals',
      {
        connectionId: write.id,
        database: target.database,
        schema: target.schema,
      },
    );
    const steps = [
      { id: 'orders', kind: 'source', datasetId: sourceId },
      { id: 'products', kind: 'source', datasetId: productsId },
      {
        id: 'join',
        kind: 'join',
        input: 'orders',
        right: 'products',
        leftKey: 'product_id',
        rightKey: 'product_id',
        mode: 'left',
        cardinality: 'many-to-one',
        columns: [{ column: 'name', as: 'product' }],
      },
      {
        id: 'grouped',
        kind: 'aggregate',
        input: 'join',
        groupBy: ['product'],
        metrics: [
          { op: 'sum', column: 'amount', as: 'total' },
          { op: 'count', as: 'orders' },
        ],
      },
      {
        id: 'output',
        kind: 'output',
        input: 'grouped',
        datasetId: destinationId,
      },
    ];
    const incremental = {
      sourceStepId: 'orders',
      watermarkColumn: 'changed_at',
      lookbackSeconds: 60,
    };
    const create = async (config?: typeof incremental) => {
      const saved = await api()
        .post(base)
        .send({
          name: config ? 'Incremental joined orders' : 'Full comparison',
          graph: { format: 1, steps, incremental: config },
        })
        .expect(201);
      const id = saved.body.data.id as string;
      await api()
        .post(`${base}/${id}/versions`)
        .send({ revision: 1 })
        .expect(201);
      return id;
    };
    await api()
      .post(base)
      .send({
        name: 'Unsupported watermark',
        graph: {
          format: 1,
          steps,
          incremental: { ...incremental, watermarkColumn: 'amount' },
        },
      })
      .expect(400);
    const pipelineId = await create(incremental);
    const url = `${base}/${pipelineId}`;
    const checkpoints = () =>
      prisma.pipelineCheckpoint.findUnique({
        where: { pipelineId_revision: { pipelineId, revision: 1 } },
      });
    const waitForRun = async (runId: string, pipelineUrl: string) => {
      const limit = Date.now() + 24_000;
      while (Date.now() < limit) {
        const current = await prisma.pipelineRun.findUnique({
          where: { id: runId },
          select: { status: true },
        });
        if (
          current &&
          ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(current.status)
        ) {
          const latest = await api()
            .get(`${pipelineUrl}/runs/${runId}`)
            .expect(200);
          return latest.body.data;
        }
        if (worker?.exitCode !== null) throw new Error(workerError);
        await new Promise((done) => setTimeout(done, 250));
      }
      throw new Error('The incremental job did not finish. ' + workerError);
    };
    const enqueue = async (pipelineUrl = url) => {
      const created = await api()
        .post(`${pipelineUrl}/runs`)
        .send({ revision: 1, idempotencyKey: randomUUID() })
        .expect(201);
      return waitForRun(created.body.data.id as string, pipelineUrl);
    };
    const publish = (id: string, expectedRevision: number) =>
      api().post(`${url}/runs/${id}/publish`).send({ expectedRevision });
    const rows = async (revision: number) =>
      (
        await api()
          .get(
            `${base}/datasets/${destinationId}/publications/${revision}/rows?limit=25`,
          )
          .expect(200)
      ).body.data.rows;
    const readTable = async (run: {
      manifest: { postgres: { table: string } };
    }) => {
      const table = run.manifest.postgres.table;
      expect(table).toMatch(/^pl_[a-f0-9]{32}$/);
      return (
        await output.query(
          `SELECT product, total::text, orders::text FROM fixture_output."${table}" ORDER BY product NULLS LAST`,
        )
      ).rows;
    };
    const total = (money: string, count: string) =>
      expect.arrayContaining([
        ['Desk', money, count],
        [null, '90071992547409.93', '1'],
      ]);

    const first = await enqueue();
    expect(first).toMatchObject({ status: 'SUCCEEDED', errorCode: null });
    expect(first).not.toHaveProperty('incrementalCandidate');
    expect(await checkpoints()).toBeNull();
    await publish(first.id, 0).expect(201);
    expect(await checkpoints()).toMatchObject({
      runId: first.id,
      snapshot: {
        cursor: {
          timestamp: '2026-12-03 00:00:00.000002+00',
          primaryKey: ['2', '1'],
        },
      },
    });
    expect(await rows(1)).toEqual(total('60.00', '3'));

    await sourceAdmin.query(
      `UPDATE ${incrementalFixture} SET amount = 11 WHERE order_id = 1`,
    );
    await sourceAdmin.query(`INSERT INTO ${incrementalFixture}
      VALUES (2, 2, 101, '2026-12-03 09:00:00.000002+09', 40)`);
    const second = await enqueue();
    expect(second).toMatchObject({ status: 'SUCCEEDED', errorCode: null });
    const competing = await enqueue();
    expect(competing).toMatchObject({ status: 'SUCCEEDED', errorCode: null });
    expect(await checkpoints()).toMatchObject({ runId: first.id });
    const freshFull = await enqueue(`${base}/${await create()}`);
    expect(freshFull).toMatchObject({ status: 'SUCCEEDED' });
    expect(await readTable(second)).toEqual(await readTable(freshFull));
    expect(await readTable(competing)).toEqual(await readTable(second));
    await publish(second.id, 1).expect(201);
    await publish(second.id, 1).expect(201);
    const stale = await publish(competing.id, 2).expect(409);
    expect(stale.body.message).toMatch(/source checkpoint changed/i);
    expect(
      await prisma.pipelineRun.findUnique({ where: { id: competing.id } }),
    ).toMatchObject({ publishedAt: null });
    expect(await checkpoints()).toMatchObject({
      runId: second.id,
      snapshot: {
        cursor: {
          timestamp: '2026-12-03 00:00:00.000002+00',
          primaryKey: ['2', '2'],
        },
      },
    });
    expect(await rows(2)).toEqual(total('101.00', '4'));
    expect(await rows(1)).toEqual(total('60.00', '3'));

    await sourceAdmin.query(`UPDATE ${incrementalFixture}
      SET amount = 22, changed_at = '2026-12-03 00:00:00.000003+00'
      WHERE order_id = 2 AND shard = 0`);
    await targetAdmin.query(
      'REVOKE CREATE ON SCHEMA fixture_output FROM pipeline_writer',
    );
    let failed;
    try {
      failed = await enqueue();
      expect(failed).toMatchObject({
        status: 'FAILED',
        errorCode: 'POSTGRES_TARGET_FAILED',
      });
      expect(await checkpoints()).toMatchObject({ runId: second.id });
      expect(await rows(2)).toEqual(total('101.00', '4'));
    } finally {
      await targetAdmin.query(
        'GRANT CREATE ON SCHEMA fixture_output TO pipeline_writer',
      );
    }
    const retry = await api()
      .post(`${url}/runs/${failed.id}/retry`)
      .send({ idempotencyKey: randomUUID() })
      .expect(201);
    const third = await waitForRun(retry.body.data.id as string, url);
    expect(third).toMatchObject({ status: 'SUCCEEDED', retryOfId: failed.id });
    await publish(third.id, 2).expect(201);
    expect(await checkpoints()).toMatchObject({
      runId: third.id,
      snapshot: {
        cursor: {
          timestamp: '2026-12-03 00:00:00.000003+00',
          primaryKey: ['2', '0'],
        },
      },
    });
    expect(await rows(3)).toEqual(total('103.00', '4'));

    const schemaPath = `${base}/datasets/${sourceId}/source-schema`;
    const cursorPath = `${url}/versions/1/checkpoint`;
    expect((await api().get(schemaPath).expect(200)).body.data).toMatchObject({
      compatible: true,
      watermarks: ['changed_at'],
      primaryKey: ['order_id', 'shard'],
    });
    expect((await api().get(cursorPath).expect(200)).body.data).toMatchObject({
      checkpoint: {
        runId: third.id,
        cursor: {
          timestamp: '2026-12-03 00:00:00.000003+00',
          primaryKey: ['2', '0'],
        },
      },
    });
    await sourceAdmin.query(
      `ALTER TABLE ${incrementalFixture} DROP COLUMN amount`,
    );
    expect((await api().get(schemaPath).expect(200)).body.data).toMatchObject({
      compatible: false,
      removed: [{ name: 'amount', type: 'DECIMAL(18,2)' }],
    });
    expect(await enqueue()).toMatchObject({
      status: 'FAILED',
      errorCode: 'SOURCE_SCHEMA_CHANGED',
    });
    expect(await checkpoints()).toMatchObject({ runId: third.id });
    expect(await rows(3)).toEqual(total('103.00', '4'));
  }, 120_000);

  it('PL-09 only exposes a bounded rejected-row table to the pipeline operator', async () => {
    const read = await registerConnection(source, true, 'Rejected row fixture');
    const registered = await api()
      .post(`${base}/datasets`)
      .send({
        kind: 'POSTGRES_SOURCE',
        name: 'Orders with invalid notes',
        postgres: {
          connectionId: read.id,
          database: source.database,
          schema: source.schema,
          table: 'orders',
        },
      })
      .expect(201);
    const destination = await api()
      .post(`${base}/datasets`)
      .send({ kind: 'PARQUET_OUTPUT', name: 'Valid casts' })
      .expect(201);
    const saved = await api()
      .post(base)
      .send({
        name: 'Orders rejected rows',
        graph: {
          format: 1,
          steps: [
            {
              id: 'orders',
              kind: 'source',
              datasetId: registered.body.data.id,
            },
            {
              id: 'parse-note',
              kind: 'cast',
              input: 'orders',
              column: 'note',
              to: 'integer',
              as: 'numeric_note',
              onError: 'drop',
            },
            {
              id: 'output',
              kind: 'output',
              input: 'parse-note',
              datasetId: destination.body.data.id,
            },
          ],
        },
      })
      .expect(201);
    const id = saved.body.data.id as string;
    const url = `${base}/${id}`;
    await api().post(`${url}/versions`).send({ revision: 1 }).expect(201);
    const queued = await api()
      .post(`${url}/runs`)
      .send({ revision: 1, idempotencyKey: randomUUID() })
      .expect(201);
    const run = await waitForFixtureRun(id, queued.body.data.id as string);
    expect(run).toMatchObject({
      status: 'SUCCEEDED',
      manifest: {
        rows: 1,
        steps: expect.arrayContaining([
          expect.objectContaining({ id: 'parse-note', rejectedRows: 3 }),
        ]),
      },
    });
    const rejectedUrl = `${url}/runs/${run.id}/steps/parse-note/rejected`;
    const rejected = await api().get(rejectedUrl).expect(200);
    expect(rejected.body.data).toMatchObject({ scope: 'sample', totalRows: 3 });
    expect(rejected.body.data.rows.map((row: unknown[]) => row[6])).toEqual(
      expect.arrayContaining(['', 'cancelled', 'unmatched']),
    );
    expect(
      Buffer.byteLength(JSON.stringify(rejected.body.data)),
    ).toBeLessThanOrEqual(4096);
    const outsider = await prisma.user.create({
      data: {
        email: `reject-view-${randomUUID()}@example.test`,
        isOnboarded: true,
        isEmailVerified: true,
      },
    });
    try {
      const outsiderToken = app.get(JwtService).sign({
        sub: outsider.id,
        email: outsider.email,
        role: 'user',
        type: 'access',
      });
      await request(app.getHttpServer())
        .get(rejectedUrl)
        .set('Authorization', `Bearer ${outsiderToken}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .expect(404);
    } finally {
      await prisma.user.delete({ where: { id: outsider.id } });
    }
  }, 45_000);

  it('PL-10 deduplicates dispatch, pauses and resumes, skips overlaps, and backfills only the requested interval', async () => {
    const read = await registerConnection(source, true, 'Scheduled orders');
    const write = await registerConnection(target, false, 'Scheduled output');
    const data = await api()
      .post(`${base}/datasets`)
      .send({
        kind: 'POSTGRES_SOURCE',
        name: 'Scheduled orders source',
        postgres: {
          connectionId: read.id,
          database: source.database,
          schema: source.schema,
          table: 'orders',
        },
      })
      .expect(201);
    const destination = await api()
      .post(`${base}/datasets`)
      .send({
        kind: 'POSTGRES_OUTPUT',
        name: 'Scheduled output destination',
        postgres: {
          connectionId: write.id,
          database: target.database,
          schema: target.schema,
        },
      })
      .expect(201);
    const graph = {
      format: 1,
      incremental: {
        sourceStepId: 'orders',
        watermarkColumn: 'ordered_at',
        lookbackSeconds: 3600,
      },
      steps: [
        { id: 'orders', kind: 'source', datasetId: data.body.data.id },
        {
          id: 'output',
          kind: 'output',
          input: 'orders',
          datasetId: destination.body.data.id,
        },
      ],
    };
    const saved = await api()
      .post(base)
      .send({ name: 'Scheduled pipeline', graph })
      .expect(201);
    const id = saved.body.data.id as string;
    const url = `${base}/${id}`;
    const schedulePath = `${url}/schedule`;
    await api().post(`${url}/versions`).send({ revision: 1 }).expect(201);
    const pipelineService = app.get(PipelinesService);
    const runs = app.get(PipelineRunsService);
    const scheduler = new PipelineSchedulesService(
      prisma,
      pipelineService,
      runs,
    );
    const otherDispatcher = new PipelineSchedulesService(
      prisma,
      pipelineService,
      runs,
    );
    const setup = {
      revision: 1,
      generation: 0,
      timezone: 'UTC',
      localTime: '06:00',
      enabled: false,
    };
    const put = (path: string) =>
      request(app.getHttpServer())
        .put(path)
        .set('Authorization', `Bearer ${token}`)
        .set('X-Requested-With', 'XMLHttpRequest');
    const persisted = await put(schedulePath).send(setup).expect(200);
    expect(persisted.body.data).toMatchObject({ generation: 1, nextAt: null });
    const fakeNow = new Date(Date.now() + 2 * 86_400_000);
    await scheduler.dispatchDue(fakeNow);
    expect(await prisma.pipelineRun.count({ where: { pipelineId: id } })).toBe(
      0,
    );
    const enabled = await scheduler.save(
      ownerId,
      id,
      { ...setup, generation: 1, enabled: true },
      fakeNow,
    );
    await put(schedulePath)
      .send({ ...setup, generation: 1 })
      .expect(409);
    const slot = enabled.nextAt!;
    const atSlot = new Date(+slot + 2_000);
    await Promise.all([
      scheduler.dispatchDue(atSlot),
      otherDispatcher.dispatchDue(atSlot),
    ]);
    const scheduled = await prisma.pipelineRun.findMany({
      where: { pipelineId: id },
    });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({
      trigger: 'SCHEDULE',
      intervalEnd: slot,
      intervalStart: new Date(+slot - 86_400_000),
      revision: 1,
    });
    const completed = await waitForFixtureRun(id, scheduled[0].id);
    expect(completed).toMatchObject({
      trigger: 'SCHEDULE',
      status: 'SUCCEEDED',
      manifest: { rows: 4 },
    });
    expect(completed.intervalEnd).toBe(slot.toISOString());

    const overlapping = await prisma.pipelineRun.create({
      data: {
        pipelineId: id,
        revision: 1,
        requestedBy: ownerId,
        idempotencyKey: randomUUID(),
        status: PipelineRunStatus.RUNNING,
        deadlineAt: new Date(+slot + 20 * 86_400_000),
      },
    });
    try {
      await scheduler.dispatchDue(new Date(+slot + 86_400_000));
      expect(
        (await api().get(schedulePath).expect(200)).body.data.schedule,
      ).toMatchObject({ lastOutcome: 'SKIPPED_OVERLAP' });
    } finally {
      await prisma.pipelineRun.delete({ where: { id: overlapping.id } });
    }
    await scheduler.dispatchDue(new Date(+slot + 2 * 86_400_000 + 11 * 60_000));
    expect(
      (await api().get(schedulePath).expect(200)).body.data.schedule,
    ).toMatchObject({ lastOutcome: 'SKIPPED_MISSED' });

    const revised = await put(`${url}/draft`)
      .send({ revision: 1, graph })
      .expect(200);
    expect(revised.body.data.revision).toBe(2);
    await api().post(`${url}/versions`).send({ revision: 2 }).expect(201);
    const updated = await put(schedulePath)
      .send({ ...setup, revision: 2, generation: enabled.generation })
      .expect(200);
    expect(updated.body.data).toMatchObject({
      revision: 2,
      enabled: false,
      nextAt: null,
    });
    expect(
      (await api().get(`${url}/runs/${completed.id}`).expect(200)).body.data
        .revision,
    ).toBe(1);

    const range = {
      generation: updated.body.data.generation,
      includeFailed: false,
      from: '2026-12-03T06:00:00.000Z',
      until: '2026-12-04T06:00:00.000Z',
    };
    await api()
      .post(`${schedulePath}/backfill/preview`)
      .send({ ...range, generation: 1 })
      .expect(409);
    const preview = await api()
      .post(`${schedulePath}/backfill/preview`)
      .send(range)
      .expect(201);
    expect(preview.body.data.intervals).toEqual([
      {
        start: '2026-12-02T06:00:00.000Z',
        end: '2026-12-03T06:00:00.000Z',
        action: 'create',
        previousRunId: null,
      },
    ]);
    expect(await prisma.pipelineRun.count({ where: { pipelineId: id } })).toBe(
      1,
    );
    const queued = await api()
      .post(`${schedulePath}/backfill`)
      .send(range)
      .expect(201);
    const result = await waitForFixtureRun(id, queued.body.data.runs[0]);
    expect(result).toMatchObject({
      revision: 2,
      trigger: 'BACKFILL',
      status: 'SUCCEEDED',
      intervalStart: '2026-12-02T06:00:00.000Z',
      intervalEnd: '2026-12-03T06:00:00.000Z',
      manifest: { rows: 2 },
    });
    expect(result.manifest.postgres).toBeUndefined();
    const rows = await api()
      .get(`${url}/runs/${result.id}/steps/output/preview`)
      .expect(200);
    expect(rows.body.data.rows.map((row: unknown[]) => row[0])).toEqual([
      '3',
      '9007199254740993',
    ]);
    await api()
      .post(`${url}/runs/${result.id}/publish`)
      .send({ expectedRevision: 0 })
      .expect(409);
    expect(
      await prisma.pipelineCheckpoint.findUnique({
        where: { pipelineId_revision: { pipelineId: id, revision: 2 } },
      }),
    ).toBeNull();
    expect(
      (await api().post(`${schedulePath}/backfill`).send(range).expect(201))
        .body.data.runs,
    ).toEqual([]);

    const missingRange = {
      ...range,
      from: '2026-12-04T06:00:00.000Z',
      until: '2026-12-05T06:00:00.000Z',
    };
    const failedSlot = await prisma.pipelineRun.create({
      data: {
        pipelineId: id,
        revision: 2,
        requestedBy: ownerId,
        idempotencyKey: randomUUID(),
        trigger: 'BACKFILL',
        intervalStart: new Date(range.from),
        intervalEnd: new Date(missingRange.from),
        status: PipelineRunStatus.FAILED,
        errorCode: 'SOURCE_TIMEOUT',
      },
    });
    const skip = await api()
      .post(`${schedulePath}/backfill/preview`)
      .send(missingRange)
      .expect(201);
    expect(skip.body.data.intervals).toEqual([
      expect.objectContaining({ action: 'skip', previousRunId: failedSlot.id }),
    ]);
    const retryRange = { ...missingRange, includeFailed: true };
    const retryPlan = await api()
      .post(`${schedulePath}/backfill/preview`)
      .send(retryRange)
      .expect(201);
    expect(retryPlan.body.data.intervals).toEqual([
      expect.objectContaining({
        action: 'replay',
        previousRunId: failedSlot.id,
      }),
    ]);
    const replay = await api()
      .post(`${schedulePath}/backfill`)
      .send(retryRange)
      .expect(201);
    expect(await waitForFixtureRun(id, replay.body.data.runs[0])).toMatchObject(
      {
        status: 'SUCCEEDED',
        trigger: 'BACKFILL',
        manifest: { rows: 0 },
      },
    );
  }, 65_000);

  it('PL-12 pauses admission, drains existing work and restores a publication without reusing revision numbers', async () => {
    const registered = await api()
      .post(`${base}/datasets`)
      .send({ kind: 'SAMPLE_ORDERS', name: 'Operator sample' })
      .expect(201);
    const destination = await api()
      .post(`${base}/datasets`)
      .send({ kind: 'PARQUET_OUTPUT', name: 'Operator restore destination' })
      .expect(201);
    const datasetId = destination.body.data.id as string;
    const graph = (withFilter: boolean) => ({
      format: 1,
      steps: [
        { id: 'orders', kind: 'source', datasetId: registered.body.data.id },
        ...(withFilter
          ? [{ id: 'active', kind: 'filter', input: 'orders', equals: false }]
          : []),
        {
          id: 'output',
          kind: 'output',
          input: withFilter ? 'active' : 'orders',
          datasetId,
        },
      ],
    });
    const saved = await api()
      .post(base)
      .send({ name: 'Publication restore', graph: graph(false) })
      .expect(201);
    const id = saved.body.data.id as string;
    const url = `${base}/${id}`;
    const outputPath = `${base}/datasets/${datasetId}/publications`;
    const submitRun = (revision: number) =>
      api()
        .post(`${url}/runs`)
        .send({ revision, idempotencyKey: randomUUID() });
    const publish = (runId: string, expectedRevision: number) =>
      api().post(`${url}/runs/${runId}/publish`).send({ expectedRevision });
    const activate = (revision: number, expectedRevision: number) =>
      api()
        .post(`${outputPath}/${revision}/activate`)
        .send({ expectedRevision });

    await api().post(`${url}/versions`).send({ revision: 1 }).expect(201);
    const first = await submitRun(1).expect(201);
    const baseline = await waitForFixtureRun(id, first.body.data.id as string);
    expect(baseline).toMatchObject({
      status: 'SUCCEEDED',
      manifest: { rows: 3 },
    });
    await publish(baseline.id, 0).expect(201);

    await request(app.getHttpServer())
      .put(`${url}/draft`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .send({ revision: 1, graph: graph(true) })
      .expect(200);
    await api().post(`${url}/versions`).send({ revision: 2 }).expect(201);
    const second = await submitRun(2).expect(201);
    const newer = await waitForFixtureRun(id, second.body.data.id as string);
    expect(newer).toMatchObject({
      status: 'SUCCEEDED',
      manifest: { rows: 2 },
    });
    await publish(newer.id, 1).expect(201);
    expect((await api().get(outputPath).expect(200)).body.data).toMatchObject({
      revision: 2,
      runId: newer.id,
    });

    const accepted = await submitRun(2).expect(201);
    const previousPause = process.env.PIPELINE_INTAKE_PAUSED;
    let drained;
    process.env.PIPELINE_INTAKE_PAUSED = '1';
    try {
      await submitRun(2).expect(503);
      drained = await waitForFixtureRun(id, accepted.body.data.id as string);
      expect(drained).toMatchObject({ status: 'SUCCEEDED' });
      await publish(drained.id, 2).expect(503);
      await activate(1, 1).expect(409);
      await activate(1, 2).expect(201);
      const current = await api().get(outputPath).expect(200);
      expect(current.body.data).toMatchObject({
        revision: 1,
        runId: baseline.id,
      });
      expect(
        (await api().get(`${outputPath}/2/preview`).expect(200)).body.data
          .totalRows,
      ).toBe(2);
      const audit = await prisma.auditLog.findFirst({
        where: { action: 'pipeline.publication.activate', userId: ownerId },
      });
      expect(JSON.parse(audit!.details!)).toEqual({
        datasetId,
        from: 2,
        to: 1,
        runId: baseline.id,
      });
      expect(
        await prisma.pipelineDataset.findUnique({ where: { id: datasetId } }),
      ).toMatchObject({
        activePublicationRevision: 1,
        publishedRevision: 2,
      });
    } finally {
      if (previousPause === undefined)
        delete process.env.PIPELINE_INTAKE_PAUSED;
      else process.env.PIPELINE_INTAKE_PAUSED = previousPause;
    }
    await publish(drained.id, 2).expect(201);
    expect((await api().get(outputPath).expect(200)).body.data).toMatchObject({
      revision: 3,
      runId: drained.id,
    });
    expect(
      (await api().get(`${outputPath}/1/preview`).expect(200)).body.data
        .totalRows,
    ).toBe(3);
  }, 70_000);
});
