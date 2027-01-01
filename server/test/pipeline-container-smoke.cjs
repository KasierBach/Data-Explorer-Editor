const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { JwtService } = require('@nestjs/jwt');
const { Pool } = require('pg');

const base = 'http://pipeline-api:3001/api';
const database = 'postgresql://e2e:e2e-local-only@postgres:5432/data_explorer_e2e';
const accessSecret = 'pipeline-container-fixture-access-secret';
if (
  process.env.DATABASE_URL !== database ||
  process.env.API_PUBLIC_URL !== base ||
  process.env.JWT_SECRET !== accessSecret
) {
  throw new Error('The smoke test requires the synthetic Compose runtime fixture.');
}

async function smoke() {
  const pool = new Pool({ connectionString: database, connectionTimeoutMillis: 5000 });
  const id = randomUUID();
  const email = 'pipeline-image-' + id + '@example.test';
  try {
    await pool.query(
      'INSERT INTO "User" (id,email,"isOnboarded","isEmailVerified","legalAcceptedAt","updatedAt") VALUES ($1,$2,true,true,now(),now())',
      [id, email],
    );
    const jwt = new JwtService({ secret: accessSecret }).sign({
      sub: id, email, role: 'user', type: 'access',
    });

    async function request(path, body) {
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + jwt,
          'X-Requested-With': 'XMLHttpRequest',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });
      const content = await response.json();
      assert.equal(response.status, body === undefined ? 200 : 201,
        path + ' returned ' + response.status + ' ' + (content.message ?? ''));
      return content.data;
    }

    const sourceDatabase = 'data_explorer_pipeline_source';
    const targetDatabase = 'data_explorer_pipeline_target';
    const connection = (host, name, databaseName, username, password, readOnly) =>
      request('/connections', {
        host, name, database: databaseName, username, password, readOnly,
        type: 'postgres', port: 5432, tls: true, allowQueryExecution: true,
      });
    const sourceConnection = await connection('pipeline-source', 'Synthetic source', sourceDatabase,
      'pipeline_reader', 'pipeline-reader-fixture', true);
    const targetConnection = await connection('pipeline-target', 'Synthetic target', targetDatabase,
      'pipeline_writer', 'pipeline-writer-fixture', false);
    const source = await request('/pipelines/datasets', {
      kind: 'POSTGRES_SOURCE', name: 'Synthetic orders',
      postgres: { connectionId: sourceConnection.id, database: sourceDatabase, schema: 'fixture_input', table: 'orders' },
    });
    const products = await request('/pipelines/datasets', { kind: 'SAMPLE_PRODUCTS', name: 'Parquet products' });
    const output = await request('/pipelines/datasets', {
      kind: 'POSTGRES_OUTPUT', name: 'Synthetic published data',
      postgres: { connectionId: targetConnection.id, database: targetDatabase, schema: 'fixture_output' },
    });
    const pipeline = await request('/pipelines', {
      name: 'Image smoke',
      graph: {
        format: 1,
        steps: [
          { id: 'source', kind: 'source', datasetId: source.id },
          { id: 'products', kind: 'source', datasetId: products.id },
          { id: 'active', kind: 'where', input: 'source', column: 'cancelled', op: 'eq', value: false },
          {
            id: 'join', kind: 'join', input: 'active', right: 'products', leftKey: 'product_id', rightKey: 'product_id',
            mode: 'left', cardinality: 'many-to-one', columns: [{ column: 'name', as: 'product' }],
          },
          {
            id: 'sum', kind: 'aggregate', input: 'join', groupBy: ['product'],
            metrics: [{ op: 'sum', column: 'amount', as: 'total' }, { op: 'count', as: 'orders' }],
          },
          { id: 'output', kind: 'output', input: 'sum', datasetId: output.id },
        ],
      },
    });
    const path = '/pipelines/' + pipeline.id;
    await request(path + '/versions', { revision: 1 });
    const created = await request(path + '/runs', { revision: 1, idempotencyKey: randomUUID() });
    const runPath = path + '/runs/' + created.id;
    const deadline = Date.now() + 35000;
    let current;
    do {
      current = await request(runPath);
      if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(current.status)) break;
      await wait(500);
    } while (Date.now() < deadline);
    assert.equal(current.status, 'SUCCEEDED', current.errorCode ?? 'Worker deadline');
    assert.equal(current.manifest.rows, 2);
    const preview = await request(runPath + '/steps/output/preview');
    assert.equal(preview.totalRows, 2);
    await request(runPath + '/publish', { expectedRevision: 0 });
    const publication = '/pipelines/datasets/' + output.id + '/publications/1';
    const result = await request(publication + '/rows?limit=25');
    assert.deepEqual(result.rows.map((row) => row[1]).sort(), ['1840000.00', '90071992547409.93']);
    const download = await fetch(base + publication + '/download', { headers: { Authorization: 'Bearer ' + jwt } });
    assert.equal(download.status, 200);
    const parquet = Buffer.from(await download.arrayBuffer());
    assert.equal(parquet.subarray(0, 4).toString(), 'PAR1');
    assert.equal(parquet.subarray(-4).toString(), 'PAR1');
    console.log(JSON.stringify({ run: current.status, publishedRevision: result.revision, rows: result.totalRows, parquetBytes: parquet.length }));
  } finally {
    try {
      await pool.query('DELETE FROM "User" WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
}

smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
