const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { setTimeout: wait } = require('node:timers/promises');
const { JwtService } = require('@nestjs/jwt');
const { Pool } = require('pg');

const base = 'http://pipeline-api:3001/api';
const database = 'postgresql://e2e:e2e-local-only@postgres:5432/data_explorer_e2e';
const accessSecret = 'pipeline-container-fixture-access-secret';
const mode = process.argv[2];
assert.ok(['seed', 'verify'].includes(mode));
assert.equal(process.env.DATABASE_URL, database);
assert.equal(process.env.API_PUBLIC_URL, base);
assert.equal(process.env.JWT_SECRET, accessSecret);

const metadata = new Pool({ connectionString: database, connectionTimeoutMillis: 5000 });
const tokens = new JwtService({ secret: accessSecret });
const sourceDatabase = 'data_explorer_pipeline_source';
const analyticsDatabase = 'data_explorer_pipeline_target';

async function user(name) {
  const id = randomUUID();
  const email = 'restore-' + name + '-' + id + '@example.test';
  await metadata.query(
    'INSERT INTO "User" (id,email,"isOnboarded","isEmailVerified","legalAcceptedAt","updatedAt") VALUES ($1,$2,true,true,now(),now())',
    [id, email],
  );
  return { id, email };
}

async function request(actor, path, body, expected = body === undefined ? 200 : 201) {
  const token = tokens.sign({ sub: actor.id, email: actor.email, role: 'user', type: 'access' });
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Requested-With': 'XMLHttpRequest',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  if (response.ok && path.endsWith('/download')) {
    assert.equal(response.status, expected, path);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString(), 'PAR1');
    assert.equal(bytes.subarray(-4).toString(), 'PAR1');
    return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  const content = await response.json();
  assert.equal(response.status, expected, path + ' returned ' + response.status + ' ' + (content.message ?? ''));
  return content.data;
}

async function run(actor, pipelineId) {
  const path = '/pipelines/' + pipelineId + '/runs';
  const queued = await request(actor, path, { revision: 1, idempotencyKey: randomUUID() });
  const deadline = Date.now() + 30000;
  do {
    const job = await request(actor, path + '/' + queued.id);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(job.status)) {
      assert.equal(job.status, 'SUCCEEDED', job.errorCode ?? 'Worker did not complete');
      return job;
    }
    await wait(500);
  } while (Date.now() < deadline);
  throw new Error('Pipeline job did not reach a terminal state');
}

async function publication(owner, prefix, revision) {
  const path = prefix + '/' + revision;
  const info = await request(owner, path);
  const preview = await request(owner, path + '/preview');
  const results = await request(owner, path + '/rows?limit=25');
  const parquet = await request(owner, path + '/download');
  assert.equal(info.revision, revision);
  assert.equal(results.revision, revision);
  assert.equal(results.totalRows, 2);
  assert.equal(preview.totalRows, 2);
  assert.equal(info.run.manifest.sha256, parquet.sha256);
  assert.equal(info.run.manifest.bytes, parquet.bytes);
  assert.equal(info.run.manifest.postgres.rows, 2);
  const rows = results.rows.toSorted((left, right) => String(left[0]).localeCompare(String(right[0])));
  return { revision, runId: info.runId, rows, previewRows: preview.rows, parquet, receipt: info.run.manifest.postgres };
}

async function catalog(owner, outsider, outputId) {
  const path = '/pipelines/datasets/' + outputId + '/publications';
  const active = await request(owner, path);
  const versions = [];
  for (const revision of [1, 2]) versions.push(await publication(owner, path, revision));
  for (const suffix of ['', '/2', '/2/rows', '/2/preview', '/2/download']) {
    await request(outsider, path + suffix, undefined, 404);
  }
  const dataset = await metadata.query(
    'SELECT "publishedRevision", "activePublicationRevision" FROM "PipelineDataset" WHERE id = $1',
    [outputId],
  );
  assert.deepEqual(dataset.rows, [{ publishedRevision: 2, activePublicationRevision: 1 }]);
  const entries = await metadata.query(
    'SELECT details FROM "AuditLog" WHERE action = $1 AND "userId" = $2',
    ['pipeline.publication.activate', owner.id],
  );
  assert.equal(entries.rows.length, 1);
  const audit = JSON.parse(entries.rows[0].details);
  assert.deepEqual(audit, { datasetId: outputId, from: 2, to: 1, runId: versions[0].runId });
  assert.equal(active.revision, 1);
  assert.equal(active.runId, versions[0].runId);
  return { activeRevision: active.revision, appendRevision: dataset.rows[0].publishedRevision, versions, audit, forbiddenReads: 5 };
}

async function seed() {
  const owner = await user('owner');
  const outsider = await user('outsider');
  const connection = (host, databaseName, username, password, readOnly) =>
    request(owner, '/connections', {
      name: databaseName, host, database: databaseName, username, password,
      type: 'postgres', port: 5432, tls: true, readOnly, allowQueryExecution: true,
    });
  const source = await connection('pipeline-source', sourceDatabase, 'pipeline_reader', 'pipeline-reader-fixture', true);
  const target = await connection('pipeline-target', analyticsDatabase, 'pipeline_writer', 'pipeline-writer-fixture', false);
  const orders = await request(owner, '/pipelines/datasets', {
    kind: 'POSTGRES_SOURCE', name: 'Recovery fixture orders',
    postgres: { connectionId: source.id, database: sourceDatabase, schema: 'fixture_input', table: 'orders' },
  });
  const products = await request(owner, '/pipelines/datasets', { kind: 'SAMPLE_PRODUCTS', name: 'Recovery fixture products' });
  const output = await request(owner, '/pipelines/datasets', {
    kind: 'POSTGRES_OUTPUT', name: 'Recovery fixture analytics',
    postgres: { connectionId: target.id, database: analyticsDatabase, schema: 'fixture_output' },
  });
  const graph = {
    format: 1,
    steps: [
      { id: 'orders', kind: 'source', datasetId: orders.id },
      { id: 'products', kind: 'source', datasetId: products.id },
      { id: 'active', kind: 'where', input: 'orders', column: 'cancelled', op: 'eq', value: false },
      {
        id: 'join', kind: 'join', input: 'active', right: 'products', leftKey: 'product_id', rightKey: 'product_id',
        mode: 'left', cardinality: 'many-to-one', columns: [{ column: 'name', as: 'product' }],
      },
      {
        id: 'totals', kind: 'aggregate', input: 'join', groupBy: ['product'],
        metrics: [{ op: 'sum', column: 'amount', as: 'total' }, { op: 'count', as: 'orders' }],
      },
      { id: 'output', kind: 'output', input: 'totals', datasetId: output.id },
    ],
  };
  const pipeline = await request(owner, '/pipelines', { name: 'Recovery source pipeline', graph });
  const path = '/pipelines/' + pipeline.id;
  await request(owner, path + '/versions', { revision: 1 });
  const first = await run(owner, pipeline.id);
  await request(owner, path + '/runs/' + first.id + '/publish', { expectedRevision: 0 });
  const sourceAdmin = new Pool({
    host: 'pipeline-source', database: sourceDatabase, user: 'e2e',
    password: 'e2e-local-only', ssl: true, connectionTimeoutMillis: 5000,
  });
  try {
    const changed = await sourceAdmin.query('UPDATE fixture_input.orders SET amount = 600000.00 WHERE order_id = 1');
    assert.equal(changed.rowCount, 1);
  } finally {
    await sourceAdmin.end();
  }
  const second = await run(owner, pipeline.id);
  await request(owner, path + '/runs/' + second.id + '/publish', { expectedRevision: 1 });
  await request(owner, '/pipelines/datasets/' + output.id + '/publications/1/activate', { expectedRevision: 2 });
  const baseline = await catalog(owner, outsider, output.id);
  assert.deepEqual(baseline.versions[0].rows, [['Desk', '1840000.00', '2'], [null, '90071992547409.93', '1']]);
  assert.deepEqual(baseline.versions[1].rows, [['Desk', '1850000.00', '2'], [null, '90071992547409.93', '1']]);
  assert.notEqual(baseline.versions[0].parquet.sha256, baseline.versions[1].parquet.sha256);
  const ready = await request(owner, '/health/ready');
  return { mode, owner, outsider, outputId: output.id, pipelineId: pipeline.id, baseline, ready: Boolean(ready) };
}

async function verify() {
  const point = JSON.parse(await readFile('/backup/recovery-point.json', 'utf8'));
  assert.equal(point.mode, 'seed');
  const { owner, outsider, outputId, baseline } = point;
  const recovered = await catalog(owner, outsider, outputId);
  assert.deepEqual(recovered, baseline);

  // Exercise the restored worker with a packaged sample. The original source database is outside the backup.
  const sample = await request(owner, '/pipelines/datasets', { kind: 'SAMPLE_ORDERS', name: 'After restore orders' });
  const output = await request(owner, '/pipelines/datasets', { kind: 'PARQUET_OUTPUT', name: 'After restore output' });
  const pipeline = await request(owner, '/pipelines', {
    name: 'After restore worker check',
    graph: {
      format: 1, steps: [
        { id: 'orders', kind: 'source', datasetId: sample.id },
        { id: 'output', kind: 'output', input: 'orders', datasetId: output.id },
      ],
    },
  });
  const path = '/pipelines/' + pipeline.id;
  await request(owner, path + '/versions', { revision: 1 });
  const job = await run(owner, pipeline.id);
  // The packaged worker fixture has three order rows in prepare-samples.cjs.
  assert.equal(job.manifest.rows, 3);
  await request(owner, path + '/runs/' + job.id + '/publish', { expectedRevision: 0 });
  const newPublication = '/pipelines/datasets/' + output.id + '/publications';
  const next = await request(owner, newPublication);
  assert.equal(next.runId, job.id);
  const parquet = await request(owner, newPublication + '/1/download');
  assert.equal(parquet.sha256, job.manifest.sha256);
  const preview = await request(owner, newPublication + '/1/preview');
  assert.equal(preview.totalRows, 3);
  const afterNewJob = await catalog(owner, outsider, outputId);
  assert.deepEqual(afterNewJob, recovered);
  return { mode, recovered, workerStatus: job.status, workerRows: job.manifest.rows };
}

(mode === 'seed' ? seed() : verify())
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => metadata.end());
