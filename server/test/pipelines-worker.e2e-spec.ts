import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { type ChildProcess, spawn, execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { PipelineBatchWorker } from '../src/pipelines/pipeline-worker';
import { PipelinesService } from '../src/pipelines/pipelines.service';
import { encryptAttribute } from '../src/utils/crypto.util';
import { closeE2eApp, createE2eApp } from './e2e-app';

const exec = promisify(execFile);
const base = '/api/pipelines';
const workerRoot = resolve(__dirname, '../workers/pipelines');
const workerEntry = resolve(
  __dirname,
  '../dist/src/pipelines/pipeline-worker.main.js',
);
const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Pipelines API and separate DuckDB worker', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let userId: string;
  let token: string;
  let root: string;
  let tmpRoot: string;
  let pipelineId: string;
  let datasets: { orders: string; products: string; output: string };
  const previousWorkerRoot = process.env.PIPELINE_WORKER_ROOT;
  let worker: ChildProcess | undefined;
  let workerClosed: Promise<void> | undefined;
  let workerDiagnostics = '';
  let firstPublishedRunId: string;

  const api = (accessToken = token) => {
    const server = request(app.getHttpServer());
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'X-Requested-With': 'XMLHttpRequest',
    };
    return {
      get: (path: string) => server.get(path).set(headers),
      post: (path: string) => server.post(path).set(headers),
    };
  };
  const path = () => `${base}/${pipelineId}/runs`;
  async function enqueue(key: string = randomUUID()) {
    const response = await api()
      .post(path())
      .send({ revision: 1, idempotencyKey: key })
      .expect(201);
    return response.body.data as { id: string; status: string };
  }

  async function untilTerminal(id: string, runPath = path()) {
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      const result = await api().get(`${runPath}/${id}`).expect(200);
      if (
        ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(result.body.data.status)
      )
        return result.body.data;
      if (worker && worker.exitCode !== null)
        throw new Error(`Pipeline worker exited: ${workerDiagnostics}`);
      await wait(350);
    }
    throw new Error(
      `Pipeline did not reach a terminal status: ${workerDiagnostics}`,
    );
  }

  async function stopWorker() {
    if (worker?.exitCode === null) worker.kill();
    await workerClosed;
    worker = undefined;
  }

  beforeAll(async () => {
    tmpRoot = await realpath(tmpdir());
    root = await mkdtemp(join(tmpRoot, 'data-explorer-pipeline-'));
    process.env.PIPELINE_WORKER_ROOT = root;
    await exec(
      process.execPath,
      [join(workerRoot, 'prepare-samples.cjs'), root],
      { timeout: 10_000, windowsHide: true },
    );
    app = await createE2eApp();
    prisma = app.get(PrismaService);
    const user = await prisma.user.create({
      data: {
        email: `pipeline-worker-${randomUUID()}@example.test`,
        isOnboarded: true,
        isEmailVerified: true,
      },
    });
    userId = user.id;
    token = app
      .get(JwtService)
      .sign({ sub: user.id, email: user.email, role: 'user', type: 'access' });
    const register = async (kind: string) => {
      const result = await api()
        .post(`${base}/datasets`)
        .send({ name: kind, kind })
        .expect(201);
      return result.body.data.id as string;
    };
    const [orders, products, output] = await Promise.all([
      register('SAMPLE_ORDERS'),
      register('SAMPLE_PRODUCTS'),
      register('PARQUET_OUTPUT'),
    ]);
    datasets = { orders, products, output };
    const graph = {
      format: 1,
      steps: [
        { id: 'orders', kind: 'source', datasetId: orders },
        { id: 'products', kind: 'source', datasetId: products },
        { id: 'valid', kind: 'filter', input: 'orders', equals: false },
        { id: 'candidate', kind: 'output', input: 'valid', datasetId: output },
      ],
    };
    const definition = await api()
      .post(base)
      .send({ name: 'Worker smoke test', graph })
      .expect(201);
    pipelineId = definition.body.data.id;
    await api()
      .post(`${base}/${pipelineId}/versions`)
      .send({ revision: 1 })
      .expect(201);
  }, 30_000);

  afterAll(async () => {
    try {
      await stopWorker();
      if (userId) await prisma.user.delete({ where: { id: userId } });
    } finally {
      if (previousWorkerRoot === undefined)
        delete process.env.PIPELINE_WORKER_ROOT;
      else process.env.PIPELINE_WORKER_ROOT = previousWorkerRoot;
      if (app) await closeE2eApp(app);
      if (root && dirname(root) === tmpRoot)
        await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('bounds queued jobs, deduplicates requests and cancels before compute starts', async () => {
    const key = randomUUID();
    const results = await Promise.all([enqueue(key), enqueue(key)]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0].status).toBe('QUEUED');
    await api()
      .post(path())
      .send({ revision: 2, idempotencyKey: key })
      .expect(409);
    await api()
      .post(path())
      .send({ revision: 2, idempotencyKey: randomUUID() })
      .expect(404);

    const extras = await Promise.all([enqueue(), enqueue(), enqueue()]);
    await api()
      .post(path())
      .send({ revision: 1, idempotencyKey: randomUUID() })
      .expect(429);
    for (const run of [results[0], ...extras]) {
      const result = await api().post(`${path()}/${run.id}/cancel`).expect(201);
      expect(result.body.data).toMatchObject({
        status: 'CANCELLED',
        manifest: null,
      });
    }
  });

  it('bounds a workspace under ten users and releases a slot only after an active job stops', async () => {
    const users = await Promise.all(
      Array.from({ length: 10 }, () =>
        prisma.user.create({
          data: {
            email: `pipeline-load-${randomUUID()}@example.test`,
            isOnboarded: true,
            isEmailVerified: true,
          },
        }),
      ),
    );
    const organization = await prisma.organization.create({
      data: {
        name: 'Synthetic shared pipeline workspace',
        slug: `pipeline-load-${randomUUID()}`,
        members: {
          create: users.map(({ id }) => ({ userId: id, role: 'MEMBER' })),
        },
      },
    });
    const organizationId = organization.id;
    const processes: Promise<void>[] = [];
    const accepted: { runPath: string; id: string; accessToken: string }[] = [];
    try {
      const [source, target] = await Promise.all([
        prisma.pipelineDataset.create({
          data: {
            name: 'Orders',
            kind: 'SAMPLE_ORDERS',
            organizationId,
            ownerId: users[0].id,
          },
        }),
        prisma.pipelineDataset.create({
          data: {
            name: 'Output',
            kind: 'PARQUET_OUTPUT',
            organizationId,
            ownerId: users[0].id,
          },
        }),
      ]);
      const graph = {
        format: 1,
        steps: [
          { id: 'orders', kind: 'source', datasetId: source.id },
          {
            id: 'candidate',
            kind: 'output',
            input: 'orders',
            datasetId: target.id,
          },
        ],
      };
      const attempts = await Promise.all(
        users.map(async (user) => {
          const pipeline = await prisma.pipeline.create({
            data: {
              name: 'Workspace slot fixture',
              ownerId: user.id,
              organizationId,
              draft: graph,
              versions: { create: { revision: 1, graph } },
            },
          });
          const accessToken = app.get(JwtService).sign({
            sub: user.id,
            email: user.email,
            role: 'user',
            type: 'access',
          });
          const runPath = `${base}/${pipeline.id}/runs`;
          const response = await api(accessToken)
            .post(runPath)
            .send({ revision: 1, idempotencyKey: randomUUID() });
          if (response.status === 201)
            accepted.push({
              runPath,
              id: response.body.data.id as string,
              accessToken,
            });
          return response.status;
        }),
      );
      expect(attempts.filter((status) => status === 201)).toHaveLength(8);
      expect(attempts.filter((status) => status === 429)).toHaveLength(2);

      await mkdir(join(root, 'runs'), { recursive: true });
      const nativeHold = join(root, 'hold-candidate.cjs');
      await writeFile(
        nativeHold,
        "const input=JSON.parse(process.argv[2]); require('node:fs').writeFileSync(input.destination, 'partial'); setInterval(() => {}, 100);",
      );
      const createWorker = () =>
        new PipelineBatchWorker(
          prisma,
          app.get(PipelinesService),
          join(root, 'samples'),
          join(root, 'runs'),
          nativeHold,
        );
      const competing = accepted.slice(0, 2);
      for (const entry of competing) {
        const task = createWorker().process(entry.id);
        task.catch(() => undefined);
        processes.push(task);
      }
      let activeId: string | undefined;
      const deadline = Date.now() + 8_000;
      while (!activeId && Date.now() < deadline) {
        const active = await prisma.pipelineRun.findMany({
          where: {
            id: { in: competing.map(({ id }) => id) },
            status: 'RUNNING',
          },
          select: { id: true },
        });
        expect(active.length).toBeLessThanOrEqual(1);
        activeId = active[0]?.id;
        if (!activeId) await wait(100);
      }
      expect(activeId).toBeDefined();
      const active = competing.find(({ id }) => id === activeId);
      if (!active) throw new Error('Expected a claimed workspace slot');
      const activeFile = join(root, 'runs', active.id, 'candidate.parquet');
      let partial = '';
      while (!partial && Date.now() < deadline) {
        partial = await readFile(activeFile, 'utf8').catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return '';
            throw error;
          },
        );
        if (!partial) {
          const state = await prisma.pipelineRun.findUniqueOrThrow({
            where: { id: active.id },
            select: { status: true, errorCode: true },
          });
          if (state.status !== 'RUNNING') {
            throw new Error(
              `Fixture process ended before writing its marker: ${state.status} ${state.errorCode ?? ''}`,
            );
          }
          await wait(100);
        }
      }
      expect(partial).toBe('partial');
      await api(active.accessToken)
        .post(`${active.runPath}/${active.id}/cancel`)
        .expect(201);
      await Promise.all(processes);
      const cancelled = await api(active.accessToken)
        .get(`${active.runPath}/${active.id}`)
        .expect(200);
      expect(cancelled.body.data).toMatchObject({
        status: 'CANCELLED',
        manifest: null,
      });
      await expect(readFile(activeFile)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const queued = competing.find(({ id }) => id !== activeId);
      if (!queued) throw new Error('Expected the competing run to stay queued');
      expect(
        (
          await api(queued.accessToken)
            .get(`${queued.runPath}/${queued.id}`)
            .expect(200)
        ).body.data.status,
      ).toBe('QUEUED');
    } finally {
      await prisma.pipelineRun.updateMany({
        where: { id: { in: accepted.map(({ id }) => id) }, status: 'RUNNING' },
        data: { status: 'CANCEL_REQUESTED' },
      });
      await Promise.allSettled(processes);
      await prisma.organization.delete({ where: { id: organizationId } });
      await prisma.user.deleteMany({
        where: { id: { in: users.map(({ id }) => id) } },
      });
    }
  }, 30_000);

  it('T38 measures a 100,000-row copy beside interactive PostgreSQL queries and rejects over-budget input', async () => {
    const sourceUrl = new URL(process.env.E2E_DATABASE_URL ?? '');
    if (
      sourceUrl.hostname !== '127.0.0.1' ||
      sourceUrl.pathname !== '/data_explorer_e2e'
    ) {
      throw new Error(
        'The benchmark requires the isolated local PostgreSQL fixture',
      );
    }
    const connection = await prisma.connection.create({
      data: {
        userId,
        name: 'PL-07 interactive benchmark',
        type: 'postgres',
        host: sourceUrl.hostname,
        port: Number(sourceUrl.port),
        username: decodeURIComponent(sourceUrl.username),
        password: encryptAttribute(decodeURIComponent(sourceUrl.password)),
        database: 'data_explorer_e2e',
        readOnly: true,
        allowQueryExecution: true,
      },
    });
    const managedSamples = await mkdtemp(join(root, 'load-input-'));
    const runRoot = join(root, 'runs');
    await mkdir(runRoot, { recursive: true });
    const fixtureFile = join(managedSamples, 'orders.parquet');
    const ordersOnly = {
      format: 1,
      steps: [
        { id: 'orders', kind: 'source', datasetId: datasets.orders },
        {
          id: 'output',
          kind: 'output',
          input: 'orders',
          datasetId: datasets.output,
        },
      ],
    };
    const created = await api()
      .post(base)
      .send({ name: 'Synthetic 100k', graph: ordersOnly })
      .expect(201);
    const baseUrl = `${base}/${created.body.data.id}`;
    await api().post(`${baseUrl}/versions`).send({ revision: 1 }).expect(201);
    const enqueueBenchmark = async () => {
      const result = await api()
        .post(`${baseUrl}/runs`)
        .send({ revision: 1, idempotencyKey: randomUUID() })
        .expect(201);
      return result.body.data.id as string;
    };
    const timedQuery = async () => {
      const started = performance.now();
      const response = await api()
        .post('/api/query')
        .send({
          connectionId: connection.id,
          sql: 'SELECT COUNT(*)::INTEGER AS rows FROM generate_series(1, 10000)',
          confirmed: true,
        })
        .expect(201);
      expect(response.body.data.rows[0].rows).toBe(10_000);
      return Math.round((performance.now() - started) * 100) / 100;
    };
    const batch = new PipelineBatchWorker(
      prisma,
      app.get(PipelinesService),
      managedSamples,
      runRoot,
      join(workerRoot, 'duckdb-job.cjs'),
    );
    try {
      const literal =
        "'" + fixtureFile.replaceAll('\\', '/').replaceAll("'", "''") + "'";
      await exec(
        process.execPath,
        [
          '-e',
          "const { DuckDBConnection } = require('@duckdb/node-api'); (async () => { const conn = await DuckDBConnection.create(); try { await conn.run(process.argv[1]); } finally { conn.closeSync(); } })().catch(error => { console.error(error.message); process.exitCode = 1; });",
          `COPY (SELECT i::INT AS order_id, 5.25::DECIMAL(12,2) AS amount FROM range(100000) AS orders(i)) TO ${literal} (FORMAT PARQUET)`,
        ],
        { cwd: workerRoot, timeout: 10_000, windowsHide: true },
      );
      await timedQuery(); // Warm the user's pool and query path before sampling.
      const baseline: number[] = [];
      for (let index = 0; index < 6; index++) baseline.push(await timedQuery());
      const runId = await enqueueBenchmark();
      const started = performance.now();
      const observed: { statusAtQueryStart: string; durationMs: number }[] = [];
      let elapsedMs = 0;
      await Promise.all([
        batch.process(runId).then(() => {
          elapsedMs = Math.round((performance.now() - started) * 100) / 100;
        }),
        (async () => {
          const currentStatus = async () =>
            (
              await prisma.pipelineRun.findUniqueOrThrow({
                where: { id: runId },
                select: { status: true },
              })
            ).status;
          const deadline = Date.now() + 5_000;
          while ((await currentStatus()) === 'QUEUED' && Date.now() < deadline)
            await wait(10);
          for (let index = 0; index < 6; index++) {
            const statusAtQueryStart = await currentStatus();
            observed.push({
              statusAtQueryStart,
              durationMs: await timedQuery(),
            });
          }
        })(),
      ]);
      expect(
        observed.some(
          ({ statusAtQueryStart }) => statusAtQueryStart === 'RUNNING',
        ),
      ).toBe(true);
      const details = await api().get(`${baseUrl}/runs/${runId}`).expect(200);
      expect(details.body.data).toMatchObject({
        status: 'SUCCEEDED',
        manifest: { rows: 100_000 },
      });
      const previewStart = performance.now();
      const preview = await api()
        .get(`${baseUrl}/runs/${runId}/steps/orders/preview`)
        .expect(200);
      const previewRequestMs =
        Math.round((performance.now() - previewStart) * 100) / 100;
      expect(preview.body.data).toMatchObject({
        scope: 'sample',
        totalRows: 100_000,
      });
      expect(preview.body.data.rows).toHaveLength(12);

      await truncate(fixtureFile, 16 * 1024 * 1024 + 1);
      const oversized = await enqueueBenchmark();
      await batch.process(oversized);
      const rejected = await api()
        .get(`${baseUrl}/runs/${oversized}`)
        .expect(200);
      expect(rejected.body.data).toMatchObject({
        status: 'FAILED',
        errorCode: 'INPUT_UNAVAILABLE',
        manifest: null,
      });
      await expect(
        readFile(join(runRoot, oversized, 'candidate.parquet')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      console.log(
        'PL07_INTERACTIVE ' +
          JSON.stringify({
            baseline,
            observed,
            runId,
            elapsedMs,
            previewRequestMs,
            oversizedRunId: oversized,
            oversizedBytes: 16 * 1024 * 1024 + 1,
            outputBytes: details.body.data.manifest.bytes,
          }),
      );
    } finally {
      await prisma.connection.delete({ where: { id: connection.id } });
    }
  }, 30_000);

  it('resumes persisted work after the worker starts and creates an exact Parquet candidate', async () => {
    const run = await enqueue();
    expect(run.status).toBe('QUEUED');
    await api().get('/api/health').expect(200);
    worker = spawn(process.execPath, [workerEntry], {
      env: { ...process.env, PIPELINE_WORKER_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    workerClosed = new Promise((resolve) =>
      worker?.once('close', () => resolve()),
    );
    worker.on('error', (error) => {
      workerDiagnostics = error.message;
    });
    worker.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      workerDiagnostics = (workerDiagnostics + chunk).slice(-2048);
    });
    worker.stdout?.resume();

    const result = await untilTerminal(run.id);
    expect(result).toMatchObject({
      status: 'SUCCEEDED',
      manifest: {
        artifact: 'candidate.parquet',
        sources: expect.arrayContaining([
          { kind: 'SAMPLE_ORDERS', rows: 3 },
          { kind: 'SAMPLE_PRODUCTS', rows: 2 },
        ]),
        rows: 2,
      },
    });
    const candidate = join(root, 'runs', run.id, 'candidate.parquet');
    const bytes = await readFile(candidate);
    expect(result.manifest.bytes).toBe(bytes.length);
    expect(result.manifest.sha256).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
    const inspection = await exec(
      process.execPath,
      [
        '-e',
        `
      const { DuckDBConnection } = require(process.argv[1]);
      DuckDBConnection.create().then(async c => {
        const result = await c.runAndReadAll(
          'SELECT order_id, amount::VARCHAR FROM read_parquet(?) ORDER BY order_id',
          [process.argv[2].replaceAll('\\\\', '/')]
        );
        process.stdout.write(JSON.stringify(result.getRowsJS()));
        c.closeSync();
      }).catch(error => { console.error(error); process.exitCode = 1; });
    `,
        join(workerRoot, 'node_modules/@duckdb/node-api'),
        candidate,
      ],
      { timeout: 10_000, windowsHide: true },
    );
    expect(JSON.parse(inspection.stdout)).toEqual([
      [1, '590000.00'],
      [3, '1250000.00'],
    ]);
  }, 30_000);

  it('runs a saved join and quality rule and reads the bounded preview through the API', async () => {
    async function executeWithMinimum(minimum: number) {
      const graph = {
        format: 1,
        steps: [
          { id: 'orders', kind: 'source', datasetId: datasets.orders },
          { id: 'products', kind: 'source', datasetId: datasets.products },
          { id: 'valid', kind: 'filter', input: 'orders', equals: false },
          {
            id: 'products_join',
            kind: 'join',
            input: 'valid',
            right: 'products',
            leftKey: 'product_id',
            rightKey: 'product_id',
            mode: 'left',
            cardinality: 'many-to-one',
            columns: [{ column: 'name', as: 'product' }],
          },
          {
            id: 'daily',
            kind: 'aggregate',
            input: 'products_join',
            groupBy: ['product'],
            metrics: [{ op: 'sum', column: 'amount', as: 'revenue' }],
          },
          {
            id: 'threshold',
            kind: 'quality',
            input: 'daily',
            rule: 'minRows',
            minimum,
          },
          {
            id: 'candidate',
            kind: 'output',
            input: 'threshold',
            datasetId: datasets.output,
          },
        ],
      };
      const saved = await api()
        .post(base)
        .send({ name: 'Transform fixture', graph })
        .expect(201);
      const definition = `${base}/${saved.body.data.id as string}`;
      await api()
        .post(`${definition}/versions`)
        .send({ revision: 1 })
        .expect(201);
      const runPath = `${definition}/runs`;
      const started = await api()
        .post(runPath)
        .send({ revision: 1, idempotencyKey: randomUUID() })
        .expect(201);
      const runId = started.body.data.id as string;
      return {
        snapshot: await untilTerminal(runId, runPath),
        runUrl: `${runPath}/${runId}`,
      };
    }
    const good = await executeWithMinimum(1);
    expect(good.snapshot).toMatchObject({
      status: 'SUCCEEDED',
      manifest: {
        rows: 1,
        steps: expect.arrayContaining([
          expect.objectContaining({
            id: 'products_join',
            inputRows: 2,
            outputRows: 2,
            matchedRows: 2,
            unmatchedRows: 0,
          }),
        ]),
      },
    });
    const previewUrl = `${good.runUrl}/steps/daily/preview`;
    const preview = await api().get(previewUrl).expect(200);
    expect(preview.body.data).toMatchObject({
      scope: 'sample',
      totalRows: 1,
      rows: [['Desk', '1840000.00']],
    });
    await api().get(`${good.runUrl}/steps/absent/preview`).expect(404);
    const outsider = await prisma.user.create({
      data: {
        email: `pipeline-outsider-${randomUUID()}@example.test`,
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
        .get(previewUrl)
        .set('Authorization', `Bearer ${outsiderToken}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .expect(404);
    } finally {
      await prisma.user.delete({ where: { id: outsider.id } });
    }

    const bad = await executeWithMinimum(2);
    expect(bad.snapshot).toMatchObject({
      status: 'FAILED',
      errorCode: 'QUALITY_FAILED',
      failedStepId: 'threshold',
      manifest: null,
    });
    await api().get(`${bad.runUrl}/steps/daily/preview`).expect(404);
    await api()
      .post(`${bad.runUrl}/publish`)
      .send({ expectedRevision: 0 })
      .expect(409);
    const retryKey = randomUUID();
    const [retry, duplicate] = await Promise.all(
      [1, 2].map(() =>
        api()
          .post(`${bad.runUrl}/retry`)
          .send({ idempotencyKey: retryKey })
          .expect(201),
      ),
    );
    expect(retry.body.data.id).toBe(duplicate.body.data.id);
    expect(retry.body.data).toMatchObject({
      retryOfId: bad.snapshot.id,
      attempt: 2,
      revision: 1,
    });
    const retriedRunPath = bad.runUrl.slice(0, bad.runUrl.lastIndexOf('/'));
    const sameInput = await untilTerminal(
      retry.body.data.id as string,
      retriedRunPath,
    );
    expect(sameInput).toMatchObject({
      status: 'FAILED',
      errorCode: 'QUALITY_FAILED',
    });

    const orders = join(root, 'samples', 'orders.parquet');
    const original = await readFile(orders);
    const changed = Buffer.from(original);
    changed[changed.length - 1] ^= 1;
    try {
      await writeFile(orders, changed);
      const response = await api()
        .post(`${retriedRunPath}/${sameInput.id as string}/retry`)
        .send({ idempotencyKey: randomUUID() })
        .expect(201);
      const wrongInput = await untilTerminal(
        response.body.data.id as string,
        retriedRunPath,
      );
      expect(wrongInput).toMatchObject({
        status: 'FAILED',
        errorCode: 'INPUT_CHANGED',
        attempt: 3,
        manifest: null,
      });
    } finally {
      await writeFile(orders, original);
    }
    const recent = await api().get(retriedRunPath).expect(200);
    expect(recent.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: bad.snapshot.id, attempt: 1 }),
        expect.objectContaining({ id: sameInput.id, attempt: 2 }),
      ]),
    );
    const prior = await api().get(previewUrl).expect(200);
    expect(prior.body.data).toEqual(preview.body.data);
  }, 30_000);

  it('publishes one version on duplicate delivery and streams the exact Parquet bytes', async () => {
    const listing = `${base}/datasets/${datasets.output}/publications`;
    const run = await enqueue();
    const snapshot = await untilTerminal(run.id);
    expect(snapshot.status).toBe('SUCCEEDED');
    await api().get(listing).expect(404);
    const publish = () =>
      api()
        .post(`${path()}/${run.id}/publish`)
        .send({ expectedRevision: 0 })
        .expect(201);
    const [first, retry] = await Promise.all([publish(), publish()]);
    expect(first.body.data).toEqual(retry.body.data);
    expect(first.body.data).toMatchObject({
      revision: 1,
      runId: run.id,
      run: {
        manifest: {
          schema: expect.arrayContaining([
            expect.objectContaining({ name: 'amount', type: 'DECIMAL(12,2)' }),
          ]),
        },
      },
    });
    firstPublishedRunId = run.id;
    const latest = await api().get(listing).expect(200);
    expect(latest.body.data).toEqual(first.body.data);
    const preview = await api().get(`${listing}/1/preview`).expect(200);
    expect(preview.body.data).toMatchObject({ scope: 'sample', totalRows: 2 });
    const download = await api()
      .get(`${listing}/1/download`)
      .responseType('blob')
      .expect(200)
      .expect('Content-Type', 'application/vnd.apache.parquet');
    const saved = await readFile(
      join(root, 'runs', run.id, 'candidate.parquet'),
    );
    expect(download.body).toEqual(saved);
  }, 30_000);

  it('keeps prior published output when a file is damaged or an outdated revision is submitted', async () => {
    const listing = `${base}/datasets/${datasets.output}/publications`;
    const [broken, successor] = await Promise.all([enqueue(), enqueue()]);
    expect((await untilTerminal(broken.id)).status).toBe('SUCCEEDED');
    expect((await untilTerminal(successor.id)).status).toBe('SUCCEEDED');
    const brokenPath = join(root, 'runs', broken.id, 'candidate.parquet');
    const damaged = await readFile(brokenPath);
    damaged[damaged.length - 1] ^= 1;
    await writeFile(brokenPath, damaged);
    await api()
      .post(`${path()}/${broken.id}/publish`)
      .send({ expectedRevision: 1 })
      .expect(409);
    await api()
      .post(`${path()}/${successor.id}/publish`)
      .send({ expectedRevision: 0 })
      .expect(409);
    expect((await api().get(listing).expect(200)).body.data.runId).toBe(
      firstPublishedRunId,
    );
    await api()
      .post(`${path()}/${successor.id}/publish`)
      .send({ expectedRevision: 1 })
      .expect(201);
    const current = await api().get(listing).expect(200);
    expect(current.body.data).toMatchObject({
      runId: successor.id,
      revision: 2,
    });
    const prior = await api().get(`${listing}/1`).expect(200);
    expect(prior.body.data).toMatchObject({
      runId: firstPublishedRunId,
      revision: 1,
    });
    await api().get(`${listing}/1/download`).responseType('blob').expect(200);
    await api().get(`${listing}/3`).expect(404);

    const expired = new Date(Date.now() - 1_000);
    await prisma.pipelineRun.updateMany({
      where: { id: { in: [broken.id, firstPublishedRunId] } },
      data: { candidateExpiresAt: expired },
    });
    const batch = new PipelineBatchWorker(
      prisma,
      app.get(PipelinesService),
      join(root, 'samples'),
      join(root, 'runs'),
      join(workerRoot, 'duckdb-job.cjs'),
    );
    await batch.pruneExpiredCandidates();
    await expect(
      readFile(join(root, 'runs', broken.id, 'candidate.parquet')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await api().get(`${listing}/1/download`).responseType('blob').expect(200);
    await api()
      .post(`${path()}/${broken.id}/publish`)
      .send({ expectedRevision: 2 })
      .expect(409);
  }, 30_000);

  it('records input failure without publishing or taking the API offline', async () => {
    await unlink(join(root, 'samples', 'products.parquet'));
    const run = await enqueue();
    const result = await untilTerminal(run.id);
    expect(result).toMatchObject({
      status: 'FAILED',
      errorCode: 'INPUT_UNAVAILABLE',
      manifest: null,
    });
    await api().get('/api/health').expect(200);
    await stopWorker();
    const waiting = await enqueue();
    expect(waiting.status).toBe('QUEUED');
    await api().post(`${path()}/${waiting.id}/cancel`).expect(201);
  }, 30_000);
});
