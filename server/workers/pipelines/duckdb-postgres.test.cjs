const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { DuckDBInstance } = require('@duckdb/node-api');
const { inputRelation, writePostgresRows } = require('./duckdb-postgres.cjs');

test('native PostgreSQL bridge keeps typed values exact through NDJSON and emits PostgreSQL string rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-explorer-duckdb-pg-'));
  const input = join(root, 'input.jsonl');
  const output = join(root, 'output.jsonl');
  const empty = join(root, 'empty.jsonl');
  let duckdb;
  try {
    await writeFile(
      input,
      '{"id":9007199254740993,"amount":90071992547409.93,"timestamp":"2026-12-01T00:00:00+00:00","remark\'s":""}\n' +
        '{"id":2,"amount":0.20,"timestamp":"2026-12-01T06:18:00+00:00","remark\'s":null}\n',
    );
    await writeFile(empty, '');
    duckdb = await DuckDBInstance.create(':memory:', {
      memory_limit: '64MB',
      threads: '1',
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
    });
    const connection = await duckdb.connect();
    try {
      await connection.run("SET TimeZone = 'UTC'");
      const relation = inputRelation([
        { name: 'id', type: 'BIGINT' },
        { name: 'amount', type: 'DECIMAL(18,2)' },
        { name: 'timestamp', type: 'TIMESTAMPTZ' },
        { name: "remark's", type: 'VARCHAR' },
      ]);
      await connection.run(
        `CREATE TEMP TABLE step_0 AS SELECT * FROM ${relation}`,
        [input.replaceAll('\\', '/')],
      );
      const result = await connection.runAndReadAll(
        `SELECT count(*)::INT FROM ${relation}`,
        [empty.replaceAll('\\', '/')],
      );
      assert.deepEqual(result.getRowsJS(), [[0]]);
      const bytes = await writePostgresRows(connection, 'step_0', output);
      const body = await readFile(output, 'utf8');
      assert.equal(bytes, Buffer.byteLength(body));
      assert.deepEqual(
        body
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line)),
        [
          [
            '9007199254740993',
            '90071992547409.93',
            '2026-12-01 00:00:00+00',
            '',
          ],
          ['2', '0.20', '2026-12-01 06:18:00+00', null],
        ],
      );
    } finally {
      connection.closeSync();
    }
  } finally {
    duckdb?.closeSync();
    await rm(root, { recursive: true, force: true });
  }
});
