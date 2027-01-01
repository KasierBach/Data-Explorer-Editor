const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { Pool } = require('pg');
const {
  writePipelinePostgresCandidate,
} = require('../dist/src/pipelines/pipeline-postgres-target.js');

const fixture = new URL(process.env.PIPELINE_TARGET_FIXTURE_URL ?? '');
assert.equal(fixture.protocol, 'postgresql:');
assert.equal(fixture.hostname, '127.0.0.1');
assert.equal(fixture.port, '15434');
assert.equal(fixture.pathname, '/data_explorer_pipeline_target');
assert.equal(fixture.username, 'pipeline_writer');
assert.equal(fixture.search, '');
assert.equal(fixture.hash, '');
const pool = new Pool({
  connectionString: fixture.href,
  connectionTimeoutMillis: 3_000,
});
const destination = {
  database: 'data_explorer_pipeline_target',
  schema: 'fixture_output',
  metadataDatabase: 'data_explorer_e2e',
};
const columns = [
  { name: 'order id', type: 'BIGINT' },
  { name: 'amount', type: 'DECIMAL(18,2)' },
  { name: 'note', type: 'VARCHAR' },
];

const deadline = () => Date.now() + 8_000;
const candidate = (rowCount) => ({
  runId: randomUUID(),
  sha256: 'e'.repeat(64),
  expectedRows: rowCount,
  columns,
});
const tableName = (runId) => `pl_${runId.replaceAll('-', '')}`;

after(() => pool.end());

test('PL-08 target writes a typed version and reuses its durable receipt for repeated publication', async () => {
  const input = candidate(2);
  async function* values() {
    yield ['9007199254740993', '90071992547409.93', ''];
    yield ['2', '0.20', null];
  }
  const first = await writePipelinePostgresCandidate(
    pool,
    destination,
    input,
    values(),
    deadline(),
  );
  assert.deepEqual(first, {
    table: tableName(input.runId),
    sha256: input.sha256,
    rows: 2,
  });
  async function* neverRead() {
    throw new Error('A committed version should skip the input stream');
  }
  assert.deepEqual(
    await writePipelinePostgresCandidate(
      pool,
      destination,
      input,
      neverRead(),
      deadline(),
    ),
    first,
  );
  const result = await pool.query(
    `SELECT "order id"::text AS id, amount::text, note
    FROM fixture_output."${first.table}" ORDER BY _pipeline_row_number`,
  );
  assert.deepEqual(result.rows, [
    { id: '9007199254740993', amount: '90071992547409.93', note: '' },
    { id: '2', amount: '0.20', note: null },
  ]);
  await assert.rejects(
    writePipelinePostgresCandidate(
      pool,
      destination,
      { ...input, sha256: 'f'.repeat(64) },
      neverRead(),
      deadline(),
    ),
    /receipt no longer matches/,
  );
});

test('PL-08 target discards a partial insert and replays the same run after rollback', async () => {
  const input = candidate(129);
  async function* values(lastAmount) {
    for (let id = 1; id <= 129; id++)
      yield [String(id), id < 129 ? '0.50' : lastAmount, null];
  }
  await assert.rejects(
    writePipelinePostgresCandidate(
      pool,
      destination,
      input,
      values('invalid'),
      deadline(),
    ),
    {
      code: '22P02',
    },
  );
  const inventory = await pool.query('SELECT to_regclass($1) AS relation', [
    `fixture_output.${tableName(input.runId)}`,
  ]);
  assert.equal(inventory.rows[0].relation, null);
  const recovered = await writePipelinePostgresCandidate(
    pool,
    destination,
    input,
    values('0.50'),
    deadline(),
  );
  assert.equal(recovered.rows, 129);
  const counts = await pool.query(
    `SELECT count(*)::int AS rows, sum(amount)::text AS total FROM fixture_output."${recovered.table}"`,
  );
  assert.deepEqual(counts.rows, [{ rows: 129, total: '64.50' }]);
});

test('PL-08 recovers the committed table when the COMMIT acknowledgement is lost', async () => {
  const input = candidate(1);
  async function* values() {
    yield ['1', '5.25', 'committed'];
  }
  const lostAck = {
    query: (...args) => pool.query(...args),
    async connect() {
      const connection = await pool.connect();
      return {
        on: (event, listener) => connection.on(event, listener),
        removeListener: (event, listener) =>
          connection.removeListener(event, listener),
        release: (discard) => connection.release(discard),
        async query(...args) {
          const result = await connection.query(...args);
          if (args[0] === 'COMMIT')
            throw new Error('Fixture dropped the commit acknowledgement');
          return result;
        },
      };
    },
  };
  const recovered = await writePipelinePostgresCandidate(
    lostAck,
    destination,
    input,
    values(),
    deadline(),
  );
  assert.deepEqual(recovered, {
    table: tableName(input.runId),
    sha256: input.sha256,
    rows: 1,
  });
  const published = await pool.query(
    `SELECT amount::text, note FROM fixture_output."${recovered.table}"`,
  );
  assert.deepEqual(published.rows, [{ amount: '5.25', note: 'committed' }]);
});

test('PL-08 target refuses the metadata database name and mismatched connection bindings', async () => {
  const input = candidate(0);
  async function* noRows() {}
  await assert.rejects(
    writePipelinePostgresCandidate(
      pool,
      { ...destination, database: destination.metadataDatabase },
      input,
      noRows(),
      deadline(),
    ),
    /dedicated analytics database/,
  );
  await assert.rejects(
    writePipelinePostgresCandidate(
      pool,
      { ...destination, database: 'fixture_wrong_database' },
      input,
      noRows(),
      deadline(),
    ),
    /does not point to the analytics database/,
  );
  const inventory = await pool.query('SELECT to_regclass($1) AS relation', [
    `fixture_output.${tableName(input.runId)}`,
  ]);
  assert.equal(inventory.rows[0].relation, null);
});
