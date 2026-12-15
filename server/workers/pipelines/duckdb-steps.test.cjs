const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFile } = require('node:child_process');
const { mkdtemp, mkdir, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { DuckDBConnection } = require('@duckdb/node-api');

const exec = promisify(execFile);
const orders = { id: 'orders', kind: 'source', datasetId: 'orders-ref' };
const products = { id: 'products', kind: 'source', datasetId: 'products-ref' };
const project = (input) => ({ id: 'result', kind: 'output', input });
const joinProducts = {
  id: 'joined',
  kind: 'join',
  input: orders.id,
  right: products.id,
  leftKey: 'product_id',
  rightKey: 'product_id',
  mode: 'left',
  cardinality: 'many-to-one',
  columns: [{ column: 'name', as: 'product' }],
};

function pathLiteral(file) {
  return "'" + file.replaceAll('\\', '/').replaceAll("'", "''") + "'";
}

async function withFixture(callback, duplicateProducts = false) {
  const root = await mkdtemp(join(tmpdir(), 'data-explorer-pl03-'));
  const input = join(root, 'input');
  const run = join(root, 'run');
  const files = {
    SAMPLE_ORDERS: join(input, 'orders.parquet'),
    SAMPLE_PRODUCTS: join(input, 'products.parquet'),
  };
  try {
    await mkdir(input);
    await mkdir(run);
    const conn = await DuckDBConnection.create();
    try {
      await conn.run(
        'COPY (SELECT * FROM (VALUES ' +
          "(1, 101, 1, '1.20', ''), (1, 101, 2, '2.40', ''), (2, 102, 1, '0.10', NULL), " +
          "(3, 101, 1, 'bad', 'keep'), (4, 103, 1, NULL, 'keep'), (5, 101, 1, '0.20', 'keep')" +
          ') AS src(order_id, product_id, revision, price, note)) TO ' +
          pathLiteral(files.SAMPLE_ORDERS) +
          ' (FORMAT PARQUET)',
      );
      await conn.run(
        "COPY (SELECT * FROM (VALUES (101, 'Desk'), (102, 'Shelf'), (104, 'Chair'), (105, 'Bench')" +
          (duplicateProducts ? ", (101, 'Second desk')" : '') +
          ') AS src(product_id, name)) TO ' +
          pathLiteral(files.SAMPLE_PRODUCTS) +
          ' (FORMAT PARQUET)',
      );
      const destination = join(run, 'candidate.parquet');
      async function execute(steps, maxRows = 100_000) {
        const job = {
          files,
          datasets: {
            'orders-ref': 'SAMPLE_ORDERS',
            'products-ref': 'SAMPLE_PRODUCTS',
          },
          steps,
          destination,
          maxRows,
          deadline: Date.now() + 30_000,
        };
        const { stdout } = await exec(
          process.execPath,
          [join(__dirname, 'duckdb-job.cjs'), JSON.stringify(job)],
          { timeout: 32_000, windowsHide: true },
        );
        return JSON.parse(stdout);
      }
      await callback({ execute, conn, destination, run, files });
    } finally {
      conn.closeSync();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('worker aggregates exact decimal after casts, deduplication and a join with unmatched keys', async () => {
  await withFixture(async ({ execute, conn, destination, run }) => {
    const result = await execute([
      orders,
      products,
      {
        id: 'price',
        kind: 'cast',
        input: 'orders',
        column: 'price',
        as: 'amount',
        to: 'decimal',
        onError: 'drop',
      },
      {
        id: 'latest',
        kind: 'dedup',
        input: 'price',
        key: 'order_id',
        orderBy: 'revision',
      },
      { ...joinProducts, input: 'latest' },
      {
        id: 'projection',
        kind: 'select',
        input: 'joined',
        columns: [
          { column: 'product', as: 'item' },
          { column: 'amount', as: 'net' },
        ],
      },
      {
        id: 'total',
        kind: 'aggregate',
        input: 'projection',
        groupBy: ['item'],
        metrics: [
          { as: 'amount', op: 'sum', column: 'net' },
          { as: 'orders', op: 'count' },
        ],
      },
      {
        id: 'threshold',
        kind: 'quality',
        input: 'total',
        rule: 'minRows',
        minimum: 3,
      },
      project('threshold'),
    ]);
    assert.equal(result.errorCode, undefined, JSON.stringify(result));
    assert.equal(result.rows, 3);
    assert.equal(
      result.steps.find((step) => step.id === 'price').rejectedRows,
      1,
    );
    const rejected = JSON.parse(await readFile(join(run, 'rejected-preview.json'), 'utf8'));
    assert.equal(rejected.price.totalRows, 1);
    assert.deepEqual(rejected.price.rows, [['3', '101', '1', 'bad', 'keep']]);
    assert.deepEqual(Object.keys(rejected), ['price']);
    assert.deepEqual(
      result.steps
        .filter((step) => step.id === 'joined')
        .map(({ matchedRows, unmatchedRows }) => [matchedRows, unmatchedRows]),
      [[3, 1]],
    );
    const output = await conn.runAndReadAll(
      'SELECT item, amount::VARCHAR, orders::INT FROM read_parquet(?) ORDER BY item NULLS LAST',
      [destination.replaceAll('\\', '/')],
    );
    assert.deepEqual(output.getRowsJS(), [
      ['Desk', '2.60', 2],
      ['Shelf', '0.10', 1],
      [null, null, 1],
    ]);
    const previews = JSON.parse(
      await readFile(join(run, 'preview.json'), 'utf8'),
    );
    assert.equal(previews.orders.scope, 'sample');
    assert.equal(previews.orders.totalRows, 6);
    assert.deepEqual(
      previews.orders.rows
        .filter((row) => row[4] === null)
        .map((row) => row[0]),
      ['2'],
    );
    assert.deepEqual(
      previews.orders.rows.filter((row) => row[4] === '').map((row) => row[0]),
      ['1', '1'],
    );
    assert.ok(
      Object.values(previews).every(
        (entry) => Buffer.byteLength(JSON.stringify(entry)) <= 4096,
      ),
    );
  });
});

test('worker preserves SQL null versus empty text when filtering', async () => {
  await withFixture(async ({ execute }) => {
    const result = await execute([
      orders,
      {
        id: 'empty',
        kind: 'where',
        input: 'orders',
        op: 'eq',
        column: 'note',
        value: '',
      },
      project('empty'),
    ]);
    assert.equal(result.rows, 2, JSON.stringify(result));
  });
});

test('timestamp casts normalize offsets to UTC before Parquet output', async () => {
  await withFixture(async ({ execute, conn, destination, files }) => {
    await rm(files.SAMPLE_ORDERS);
    await conn.run(
      "COPY (SELECT '2026-12-13 00:30:00+07:00' AS local_time) TO " +
        pathLiteral(files.SAMPLE_ORDERS) +
        ' (FORMAT PARQUET)',
    );
    const result = await execute([
      orders,
      {
        id: 'utc',
        kind: 'cast',
        input: 'orders',
        column: 'local_time',
        as: 'event_time',
        to: 'timestamp',
        onError: 'fail',
      },
      project('utc'),
    ]);
    assert.equal(result.rows, 1, JSON.stringify(result));
    const output = await conn.runAndReadAll(
      "SELECT (event_time AT TIME ZONE 'UTC')::VARCHAR FROM read_parquet(?)",
      [destination.replaceAll('\\', '/')],
    );
    assert.deepEqual(output.getRowsJS(), [['2026-12-12 17:30:00']]);
  });
});

test('worker limits each preview to a bounded sample independently of output size', async () => {
  await withFixture(async ({ execute, conn, run, files }) => {
    await rm(files.SAMPLE_ORDERS);
    await conn.run(
      'COPY (SELECT i AS id, repeat(chr(128512), 380) AS text FROM range(40) t(i)) TO ' +
        pathLiteral(files.SAMPLE_ORDERS) +
        ' (FORMAT PARQUET)',
    );
    const result = await execute([orders, project('orders')]);
    assert.equal(result.rows, 40, JSON.stringify(result));
    const previews = JSON.parse(
      await readFile(join(run, 'preview.json'), 'utf8'),
    );
    assert.equal(previews.orders.totalRows, 40);
    assert.ok(
      previews.orders.rows.length > 0 && previews.orders.rows.length <= 12,
    );
    assert.ok(previews.orders.rows.every((row) => row[1].endsWith('…')));
    assert.ok(Buffer.byteLength(JSON.stringify(previews.orders)) <= 4096);
  });
});

test('worker rejects a join that would violate the configured cardinality', async () => {
  await withFixture(async ({ execute, destination }) => {
    assert.deepEqual(
      await execute([orders, products, joinProducts, project('joined')]),
      { errorCode: 'DUPLICATE_KEY', stepId: 'joined' },
    );
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
  }, true);
});

test('worker stops a large join at its budget before materializing it', async () => {
  await withFixture(async ({ execute, destination }) => {
    const join = {
      ...joinProducts,
      input: products.id,
      right: orders.id,
      cardinality: 'one-to-many',
      columns: [{ column: 'order_id', as: 'order_id' }],
    };
    // Five matched orders and two unmatched products exceed the six-row budget.
    const result = await execute(
      [products, orders, join, project('joined')],
      6,
    );
    assert.deepEqual(result, { errorCode: 'ROW_LIMIT', stepId: 'joined' });
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
  });
});

for (const [step, errorCode] of [
  [
    {
      id: 'ties',
      kind: 'dedup',
      input: 'orders',
      key: 'order_id',
      orderBy: 'product_id',
    },
    'DUPLICATE_KEY',
  ],
  [
    {
      id: 'price',
      kind: 'cast',
      input: 'orders',
      column: 'price',
      as: 'amount',
      to: 'decimal',
      onError: 'fail',
    },
    'PARSE_FAILED',
  ],
  [
    {
      id: 'required',
      kind: 'quality',
      input: 'orders',
      rule: 'notNull',
      column: 'note',
    },
    'QUALITY_FAILED',
  ],
  [
    {
      id: 'unknown',
      kind: 'where',
      input: 'orders',
      column: 'missing',
      op: 'eq',
      value: 0,
    },
    'SCHEMA_MISMATCH',
  ],
]) {
  test('worker reports ' + errorCode + ' without a candidate', async () => {
    await withFixture(async ({ execute, destination }) => {
      assert.deepEqual(await execute([orders, step, project(step.id)]), {
        errorCode,
        stepId: step.id,
      });
      await assert.rejects(readFile(destination), { code: 'ENOENT' });
    });
  });
}
