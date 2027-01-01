const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { JwtService } = require('@nestjs/jwt');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('@prisma/client');
const { Pool } = require('pg');

const base = 'http://pipeline-api:3001/api';
const metadata = 'postgresql://e2e:e2e-local-only@postgres:5432/data_explorer_e2e';
const sourceDatabase = 'data_explorer_pipeline_source';
const workspace = 'pipeline-load-fixture';
const actorCount = 10;
const inputRows = 100000;
const phase = process.argv[2];

if (process.env.DATABASE_URL !== metadata || process.env.API_PUBLIC_URL !== base ||
    !['admit', 'measure'].includes(phase)) {
  throw new Error('Run admit or measure in the synthetic Pipelines Compose fixture.');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: metadata }) });
const jwt = new JwtService({ secret: 'pipeline-container-fixture-access-secret' });
const source = new Pool({
  host: 'pipeline-source', database: sourceDatabase, user: 'e2e',
  password: 'e2e-local-only', ssl: true, connectionTimeoutMillis: 5000,
});

const elapsedMs = (start) => Number((performance.now() - start).toFixed(2));

async function post(actor, path, body, expected = 201) {
  const token = jwt.sign({ sub: actor.id, email: actor.email, role: 'user', type: 'access' });
  const start = performance.now();
  const response = await fetch(base + path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const durationMs = elapsedMs(start);
  const payload = await response.json();
  assert.ok([expected].flat().includes(response.status),
    path + ' returned ' + response.status + ' ' + (payload.message ?? ''));
  return { status: response.status, payload, durationMs };
}

async function query(actor, connectionId) {
  const result = await post(actor, '/query', {
    connectionId, confirmed: true,
    sql: 'SELECT COUNT(*)::INTEGER AS rows FROM generate_series(1, 10000)',
  });
  assert.equal(result.payload.data.rows[0].rows, 10000);
  return result.durationMs;
}

async function admit() {
  assert.equal(await prisma.organization.count({ where: { slug: workspace } }), 0);
  await source.query(`
    CREATE TABLE fixture_input.load_orders (id integer PRIMARY KEY, amount numeric(12,2) NOT NULL);
    INSERT INTO fixture_input.load_orders SELECT i, 5.25 FROM generate_series(1, ${inputRows}) AS i;
    GRANT SELECT ON fixture_input.load_orders TO pipeline_reader;
    ANALYZE fixture_input.load_orders;
  `);
  const actors = await Promise.all(Array.from({ length: actorCount }, (_, index) =>
    prisma.user.create({
      data: { email: 'load-' + index + '@example.test', isOnboarded: true, isEmailVerified: true, legalAcceptedAt: new Date() },
    })));
  const org = await prisma.organization.create({
    data: {
      name: 'Synthetic Pipeline load', slug: workspace,
      members: { create: actors.map((actor, index) => ({ userId: actor.id, role: index === 0 ? 'OWNER' : 'MEMBER' })) },
    },
  });
  const organizationId = org.id;
  const owner = actors[0];
  const connection = (await post(owner, '/connections', {
    organizationId, name: 'Synthetic workload source', type: 'postgres',
    host: 'pipeline-source', port: 5432, database: sourceDatabase,
    username: 'pipeline_reader', password: 'pipeline-reader-fixture', tls: true,
    readOnly: true, allowQueryExecution: true,
  })).payload.data;
  const dataset = (await post(owner, '/pipelines/datasets', {
    organizationId, kind: 'POSTGRES_SOURCE', name: '100k rows',
    postgres: { connectionId: connection.id, database: sourceDatabase, schema: 'fixture_input', table: 'load_orders' },
  })).payload.data;
  const output = (await post(owner, '/pipelines/datasets', {
    organizationId, kind: 'PARQUET_OUTPUT', name: 'Synthetic load output',
  })).payload.data;
  const graph = {
    format: 1,
    steps: [
      { id: 'orders', kind: 'source', datasetId: dataset.id },
      { id: 'output', kind: 'output', input: 'orders', datasetId: output.id },
    ],
  };
  const pipelines = await Promise.all(actors.map((actor) => prisma.pipeline.create({
    data: {
      name: 'Synthetic load pipeline', organizationId, ownerId: actor.id, draft: graph,
      versions: { create: { revision: 1, graph } },
    },
  })));
  const round = () => Promise.all(actors.map((actor) => query(actor, connection.id)));
  await round();
  const baselineMs = [...await round(), ...await round()];
  const admission = await Promise.all(pipelines.map((pipeline, index) =>
    post(actors[index], '/pipelines/' + pipeline.id + '/runs',
      { revision: 1, idempotencyKey: randomUUID() }, [201, 429])));
  const deferred = admission.filter((entry) => entry.status === 429);
  assert.equal(deferred.length, 2);
  assert.ok(deferred.every((entry) => entry.payload.message === 'Pipeline queue is at capacity'));
  assert.equal(admission.filter((entry) => entry.status === 201 && entry.payload.data.status === 'QUEUED').length, 8);
  const data = await source.query("SELECT pg_total_relation_size('fixture_input.load_orders')::integer AS bytes");
  console.log(JSON.stringify({
    phase, actors: actors.length, inputRows, sourceTableBytes: data.rows[0].bytes,
    baselineMs, admission: admission.map(({ status, durationMs }) => ({ status, durationMs })),
  }));
}

async function measure() {
  const org = await prisma.organization.findUniqueOrThrow({
    where: { slug: workspace }, include: { members: { include: { user: true } }, connections: true },
  });
  const connection = org.connections[0];
  const actors = org.members.map(({ user }) => user);
  assert.equal(actors.length, actorCount);
  assert.equal(org.connections.length, 1);
  const pipelines = await prisma.pipeline.findMany({ where: { organizationId: org.id } });
  const ids = pipelines.map(({ id }) => id);
  const runs = () => prisma.pipelineRun.findMany({ where: { pipelineId: { in: ids } } });
  const observed = [];
  const deadline = Date.now() + 90000;
  let latest;
  let maxActive = 0;
  let samples = 0;
  do {
    latest = await runs();
    samples++;
    assert.equal(latest.length, 8);
    const active = latest.filter(({ status }) => ['RUNNING', 'CANCEL_REQUESTED'].includes(status)).length;
    maxActive = Math.max(maxActive, active);
    assert.ok(active <= 1, 'A shared workspace ran two jobs at once');
    if (active === 1 && observed.length < 30) {
      observed.push(...await Promise.all(actors.map((actor) => query(actor, connection.id))));
    }
    if (latest.every(({ finishedAt }) => finishedAt)) break;
    await wait(50);
  } while (Date.now() < deadline);
  for (const run of latest) {
    assert.equal(run.status, 'SUCCEEDED', run.errorCode ?? 'Batch deadline');
    assert.equal(run.manifest.rows, inputRows);
  }
  assert.equal(maxActive, 1, 'The load observer did not overlap a running job');
  assert.ok(observed.length >= actorCount, 'Expected a full ten-user query round during processing');
  const timeline = latest.sort((left, right) => +left.startedAt - +right.startedAt);
  for (const [index, run] of timeline.entries()) {
    assert.ok(run.createdAt <= run.startedAt && run.startedAt <= run.finishedAt);
    if (index > 0) {
      assert.ok(timeline[index - 1].finishedAt <= run.startedAt, 'Workspace claims overlapped');
    }
  }
  console.log(JSON.stringify({
    phase, maxActive, samples, observedMs: observed,
    runs: timeline.map((run) => ({
      queueMs: +run.startedAt - +run.createdAt,
      runMs: +run.finishedAt - +run.startedAt,
      outputRows: run.manifest.rows,
      outputBytes: run.manifest.bytes,
    })),
  }));
}

(phase === 'admit' ? admit() : measure()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => Promise.all([prisma.$disconnect(), source.end()]));
