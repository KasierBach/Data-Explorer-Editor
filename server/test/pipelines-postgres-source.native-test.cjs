const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { access, mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Pool } = require('pg');
const {
  inspectPipelinePostgresSource,
  stagePipelinePostgresSource,
} = require('../dist/src/pipelines/pipeline-postgres-source.js');

const sourceUrl = new URL(process.env.PIPELINE_SOURCE_FIXTURE_URL ?? '');
const adminUrl = new URL(process.env.PIPELINE_SOURCE_FIXTURE_ADMIN_URL ?? '');
for (const url of [sourceUrl, adminUrl]) {
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '15433');
  assert.equal(url.pathname, '/data_explorer_pipeline_source');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
}
assert.equal(sourceUrl.username, 'pipeline_reader');
assert.equal(adminUrl.username, 'e2e');
const pool = new Pool({
  connectionString: sourceUrl.href,
  connectionTimeoutMillis: 3_000,
  application_name: 'pipeline-source-native-test',
});
const admin = new Pool({
  connectionString: adminUrl.href,
  connectionTimeoutMillis: 3_000,
});
const orders = { schema: 'fixture_input', table: 'orders' };
const orderedBatch = { schema: 'fixture_input', table: 'ordered_batch' };

after(async () => {
  await Promise.all([pool.end(), admin.end()]);
});

async function withFile(action) {
  const root = await mkdtemp(join(tmpdir(), 'data-explorer-pl08-source-'));
  try {
    await action(join(root, 'snapshot.jsonl'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const limit = (override = {}) => ({
  deadline: Date.now() + 8_000,
  maxRows: 100_000,
  maxBytes: 16 * 1024 * 1024,
  checkActive: async () => {},
  ...override,
});

test('PL-08 stages raw exact bigint and decimal with typed UTC metadata and an empty/null distinction', async () => {
  await withFile(async (destination) => {
    const schema = await inspectPipelinePostgresSource(
      pool,
      orders,
      limit().deadline,
    );
    assert.deepEqual(schema.primaryKey, ['order_id']);
    assert.deepEqual(schema.columns, [
      { name: 'order_id', type: 'BIGINT' },
      { name: 'product_id', type: 'INTEGER' },
      { name: 'order_date', type: 'DATE' },
      { name: 'ordered_at', type: 'TIMESTAMPTZ' },
      { name: 'amount', type: 'DECIMAL(18,2)' },
      { name: 'cancelled', type: 'BOOLEAN' },
      { name: 'note', type: 'VARCHAR' },
    ]);
    const saved = await stagePipelinePostgresSource(
      pool,
      orders,
      schema,
      destination,
      limit(),
    );
    const file = await readFile(destination, 'utf8');
    assert.deepEqual(saved, {
      rows: 4,
      bytes: Buffer.byteLength(file),
      columns: schema.columns,
    });
    const lines = file.trimEnd().split('\n');
    assert.equal(JSON.parse(lines[0]).note, '');
    assert.equal(JSON.parse(lines[0]).ordered_at, '2026-11-30T23:00:00+00:00');
    assert.equal(JSON.parse(lines[2]).note, null);
    assert.match(lines[3], /"order_id":9007199254740993,/);
    assert.match(lines[3], /"amount":90071992547409\.93,/);
  });
});

test('PL-08 resolves a case-sensitive relation with a quoted name', async () => {
  const ref = { schema: 'fixture_input', table: 'December "Orders"' };
  const table = 'fixture_input."December ""Orders"""';
  await admin.query(`CREATE TABLE ${table} ("Order ID" bigint PRIMARY KEY)`);
  try {
    await admin.query(`INSERT INTO ${table} VALUES (12)`);
    await admin.query(`GRANT SELECT ON ${table} TO pipeline_reader`);
    await withFile(async (destination) => {
      const schema = await inspectPipelinePostgresSource(
        pool,
        ref,
        limit().deadline,
      );
      assert.deepEqual(schema.primaryKey, ['Order ID']);
      const result = await stagePipelinePostgresSource(
        pool,
        ref,
        schema,
        destination,
        limit(),
      );
      assert.equal(result.rows, 1);
      assert.equal(
        JSON.parse(await readFile(destination, 'utf8'))['Order ID'],
        12,
      );
    });
  } finally {
    await admin.query(`DROP TABLE ${table}`);
  }
});

test('PL-08 keeps one ordered source snapshot across batches while a source row is updated', async () => {
  await withFile(async (destination) => {
    const schema = await inspectPipelinePostgresSource(
      pool,
      orderedBatch,
      limit().deadline,
    );
    let fetches = 0;
    try {
      const saved = await stagePipelinePostgresSource(
        pool,
        orderedBatch,
        schema,
        destination,
        limit({
          checkActive: async () => {
            if (++fetches === 2) {
              await admin.query(
                "UPDATE fixture_input.ordered_batch SET note='changed' WHERE id=128",
              );
            }
          },
        }),
      );
      assert.equal(saved.rows, 129);
      assert.equal(fetches, 3);
      const rows = (await readFile(destination, 'utf8'))
        .trimEnd()
        .split('\n')
        .map(JSON.parse);
      assert.deepEqual(
        rows.map(({ id }) => id),
        Array.from({ length: 129 }, (_, index) => index + 1),
      );
      assert.deepEqual(rows[127], { id: 128, note: 'original' });
    } finally {
      await admin.query(
        "UPDATE fixture_input.ordered_batch SET note='original' WHERE id=128",
      );
    }
  });
});

test('PL-08 removes partial snapshots on row limit, byte limit, cancellation and deadline', async () => {
  await withFile(async (destination) => {
    const schema = await inspectPipelinePostgresSource(
      pool,
      orderedBatch,
      limit().deadline,
    );
    for (const [override, code] of [
      [{ maxRows: 68 }, 'SOURCE_ROW_LIMIT'],
      [{ maxBytes: 20 }, 'SOURCE_BYTE_LIMIT'],
      [{ deadline: Date.now() - 1 }, 'SOURCE_TIMEOUT'],
    ]) {
      await assert.rejects(
        stagePipelinePostgresSource(
          pool,
          orderedBatch,
          schema,
          destination,
          limit(override),
        ),
        { code },
      );
      await assert.rejects(access(destination), { code: 'ENOENT' });
    }
    let fetches = 0;
    const stop = new Error('Fixture cancelled after first batch');
    await assert.rejects(
      stagePipelinePostgresSource(
        pool,
        orderedBatch,
        schema,
        destination,
        limit({
          checkActive: async () => {
            if (++fetches === 2) throw stop;
          },
        }),
      ),
      stop,
    );
    await assert.rejects(access(destination), { code: 'ENOENT' });
  });
});

test('PL-08 detects schema drift and a missing table before exporting rows', async () => {
  await withFile(async (destination) => {
    const schema = await inspectPipelinePostgresSource(
      pool,
      orders,
      limit().deadline,
    );
    await admin.query(
      'ALTER TABLE fixture_input.orders ADD COLUMN new_field integer',
    );
    try {
      await assert.rejects(
        stagePipelinePostgresSource(pool, orders, schema, destination, limit()),
        {
          code: 'SOURCE_SCHEMA_CHANGED',
        },
      );
      await assert.rejects(access(destination), { code: 'ENOENT' });
    } finally {
      await admin.query(
        'ALTER TABLE fixture_input.orders DROP COLUMN new_field',
      );
    }
    await admin.query(
      'ALTER TABLE fixture_input.orders RENAME TO orders_renamed',
    );
    try {
      await assert.rejects(
        stagePipelinePostgresSource(pool, orders, schema, destination, limit()),
        {
          code: '42P01',
        },
      );
      await assert.rejects(access(destination), { code: 'ENOENT' });
    } finally {
      await admin.query(
        'ALTER TABLE fixture_input.orders_renamed RENAME TO orders',
      );
    }
  });
});

test('PL-08 removes partial output after the PostgreSQL connection drops between batches', async () => {
  await withFile(async (destination) => {
    const schema = await inspectPipelinePostgresSource(
      pool,
      orderedBatch,
      limit().deadline,
    );
    let batches = 0;
    await assert.rejects(
      stagePipelinePostgresSource(
        pool,
        orderedBatch,
        schema,
        destination,
        limit({
          checkActive: async () => {
            if (++batches !== 2) return;
            const ended = await admin.query(
              `SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity
            WHERE datname=current_database() AND usename='pipeline_reader'
              AND application_name='pipeline-source-native-test' AND state='idle in transaction'`,
            );
            assert.deepEqual(ended.rows, [{ ended: true }]);
          },
        }),
      ),
      /terminating connection|connection terminated/i,
    );
    assert.equal(batches, 2);
    await assert.rejects(access(destination), { code: 'ENOENT' });
  });
});
