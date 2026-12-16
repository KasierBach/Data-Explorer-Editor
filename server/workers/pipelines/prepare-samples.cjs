const { mkdir } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { DuckDBInstance } = require('@duckdb/node-api');

const sqlName = (file) =>
  "'" + file.replaceAll('\\', '/').replaceAll("'", "''") + "'";

async function prepare(root) {
  const samples = join(root, 'samples');
  await mkdir(root, { recursive: true });
  await mkdir(samples);
  const instance = await DuckDBInstance.create(':memory:', {
    threads: '1',
    memory_limit: '64MB',
  });
  try {
    const conn = await instance.connect();
    try {
      await conn.run(`COPY (
        SELECT order_id, product_id, CAST(order_date AS DATE) AS order_date,
               CAST(amount AS DECIMAL(12, 2)) AS amount, cancelled
        FROM (VALUES
          (1, 101, '2026-12-01', 590000, false),
          (2, 102, '2026-12-02', 360000, true),
          (3, 101, '2026-12-02', 1250000, false)
        ) AS orders(order_id, product_id, order_date, amount, cancelled)
      ) TO ${sqlName(join(samples, 'orders.parquet'))} (FORMAT PARQUET)`);
      await conn.run(`COPY (
        SELECT * FROM (VALUES (101, 'Desk'), (102, 'Shelf')) AS products(product_id, name)
      ) TO ${sqlName(join(samples, 'products.parquet'))} (FORMAT PARQUET)`);
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

if (!process.argv[2]) {
  throw new Error('Pass a dedicated local pipeline root');
}

prepare(resolve(process.argv[2])).catch((error) => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
