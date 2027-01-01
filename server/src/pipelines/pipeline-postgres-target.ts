import { isUUID } from 'class-validator';
import type { Pool } from 'pg';
import { PostgresStrategy } from '../database-strategies/postgres.strategy';

const strategy = new PostgresStrategy();
const writeBatchRows = 128;
const maxDecodedBytes = 16 * 1024 * 1024;
const ordinalColumn = '_pipeline_row_number';
const scalarOutputTypes = new Map<string, string>([
  ['BOOLEAN', 'boolean'],
  ['SMALLINT', 'smallint'],
  ['INTEGER', 'integer'],
  ['BIGINT', 'bigint'],
  ['HUGEINT', 'numeric(39,0)'],
  ['DOUBLE', 'double precision'],
  ['FLOAT', 'real'],
  ['VARCHAR', 'text'],
  ['UUID', 'uuid'],
  ['DATE', 'date'],
  ['TIMESTAMP', 'timestamp'],
  ['TIMESTAMPTZ', 'timestamptz'],
  ['TIMESTAMP WITH TIME ZONE', 'timestamptz'],
]);

type CandidateRow = readonly (string | null)[];

type PostgresCandidate = {
  runId: string;
  sha256: string;
  expectedRows: number;
  columns: { name: string; type: string }[];
};

type PostgresDestination = {
  database: string;
  schema: string;
  metadataDatabase: string;
};

type TargetReceipt = {
  table: string;
  sha256: string;
  rows: number;
};

export type PipelinePostgresReceipt = TargetReceipt & {
  database: string;
  schema: string;
};

export async function verifyPipelinePostgresReceipt(
  pool: Pool,
  runId: string,
  receipt: PipelinePostgresReceipt,
) {
  const expectedTable = `pl_${runId.replaceAll('-', '')}`;
  if (receipt.table !== expectedTable || !isUUID(runId, '4')) return false;
  const receiptTable = strategy.quoteTable(
    receipt.schema,
    '_pipeline_publications',
  );
  const outputTable = strategy.quoteTable(receipt.schema, receipt.table);
  const result = await pool.query<{ verified: boolean }>(
    `SELECT pg_catalog.current_database() = $1 AND pg_catalog.to_regclass($2) IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM ${receiptTable} WHERE run_id = $3 AND artifact_sha256 = $4 AND row_count = $5 AND output_table = $6
    ) AS verified`,
    [
      receipt.database,
      outputTable,
      runId,
      receipt.sha256,
      receipt.rows,
      receipt.table,
    ],
  );
  return result.rows[0]?.verified === true;
}

export async function readPipelinePostgresPage(
  pool: Pool,
  runId: string,
  receipt: PipelinePostgresReceipt,
  columns: readonly { name: string }[],
  offset: number,
  limit: number,
) {
  if (!(await verifyPipelinePostgresReceipt(pool, runId, receipt))) {
    throw new Error('The PostgreSQL publication receipt is unavailable.');
  }
  const columnNames = columns.map(({ name }) => strategy.quoteIdentifier(name));
  const outputTable = strategy.quoteTable(receipt.schema, receipt.table);
  const projection = columnNames.map(
    (name) => `pg_catalog.left(${name}::text, 1024)`,
  );
  const result = await pool.query<(string | null)[]>({
    text: `SELECT ${projection.join(', ')} FROM ${outputTable}
    WHERE ${ordinalColumn} > $1 ORDER BY ${ordinalColumn} LIMIT $2`,
    values: [offset, limit],
    rowMode: 'array',
  });
  return result.rows;
}

function targetColumn(column: PostgresCandidate['columns'][number]) {
  const typeName = column.type.toUpperCase();
  const scalar = scalarOutputTypes.get(typeName);
  const decimal = /^DECIMAL\((\d+),\s*(\d+)\)$/.exec(typeName);
  const columnName = strategy.quoteIdentifier(column.name);
  if (scalar) return `${columnName} ${scalar}`;
  if (decimal) {
    const precision = Number(decimal[1]);
    const scale = Number(decimal[2]);
    if (precision >= 1 && precision <= 38 && scale <= precision) {
      return `${columnName} numeric(${precision},${scale})`;
    }
  }
  throw new Error(`Unsupported PostgreSQL output type for ${column.name}.`);
}

export async function writePipelinePostgresCandidate(
  pool: Pool,
  destination: PostgresDestination,
  candidate: PostgresCandidate,
  rows: AsyncIterable<CandidateRow>,
  deadline: number,
): Promise<TargetReceipt> {
  if (
    !destination.database ||
    !destination.metadataDatabase ||
    destination.database === destination.metadataDatabase ||
    !/^[a-z][a-z0-9_]{0,62}$/.test(destination.schema) ||
    destination.schema === 'public' ||
    destination.schema.startsWith('pg_') ||
    destination.schema === 'information_schema'
  ) {
    throw new Error(
      'A dedicated analytics database and pipeline schema are required.',
    );
  }
  const { runId, sha256, columns, expectedRows } = candidate;
  if (
    !isUUID(runId, '4') ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !Number.isSafeInteger(expectedRows) ||
    expectedRows < 0 ||
    expectedRows > 100_000 ||
    !columns.length ||
    columns.length > 32 ||
    new Set(columns.map(({ name }) => name)).size !== columns.length ||
    columns.some(
      ({ name }) =>
        !name ||
        name === ordinalColumn ||
        Buffer.byteLength(name) > 63 ||
        name.includes('\u0000'),
    )
  ) {
    throw new Error('Invalid PostgreSQL output manifest.');
  }
  const definitions = columns.map(targetColumn).join(', ');
  const table = `pl_${runId.replaceAll('-', '')}`;
  const qualified = strategy.quoteTable(destination.schema, table);
  const receiptTable = strategy.quoteTable(
    destination.schema,
    '_pipeline_publications',
  );
  const client = await pool.connect();
  let completed = false;
  let commitRequested = false;
  let released = false;
  let connectionError: Error | undefined;
  const onError = (error: Error) => {
    connectionError = error;
  };
  client.on('error', onError);
  try {
    const database = await client.query<{ name: string }>(
      'SELECT pg_catalog.current_database() AS name',
    );
    if (database.rows[0]?.name !== destination.database) {
      throw new Error(
        'The connection does not point to the analytics database.',
      );
    }
    await client.query('BEGIN');
    const refreshDeadline = async () => {
      const remaining = Math.floor(deadline - Date.now());
      if (remaining < 1) throw new Error('PostgreSQL output deadline expired.');
      await client.query(
        "SELECT pg_catalog.set_config('statement_timeout', $1, true)",
        [`${remaining}ms`],
      );
    };
    await refreshDeadline();
    await client.query('SET LOCAL search_path TO pg_catalog');
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    // Serialize staging and receipt creation for one managed schema.
    await client.query(
      'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))',
      [`data-explorer-pipeline-output:${destination.schema}`],
    );
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${receiptTable} (
        run_id uuid PRIMARY KEY, artifact_sha256 text NOT NULL,
        output_table text NOT NULL, row_count integer NOT NULL
      )`,
    );
    const previous = await client.query<TargetReceipt>(
      `SELECT artifact_sha256 AS sha256, output_table AS "table", row_count AS rows
      FROM ${receiptTable} WHERE run_id = $1`,
      [runId],
    );
    const receipt = previous.rows[0];
    if (receipt) {
      const actual = await client.query<{ present: boolean }>(
        'SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present',
        [qualified],
      );
      if (
        receipt.table !== table ||
        receipt.rows !== expectedRows ||
        receipt.sha256 !== sha256 ||
        !actual.rows[0]?.present
      ) {
        throw new Error(
          'The PostgreSQL output receipt no longer matches this run.',
        );
      }
      commitRequested = true;
      await client.query('COMMIT');
      completed = true;
      return receipt;
    }

    await client.query(
      `CREATE TABLE ${qualified} (${ordinalColumn} integer PRIMARY KEY, ${definitions})`,
    );
    const pending: CandidateRow[] = [];
    async function flush() {
      await refreshDeadline();
      const values = pending.map(
        (row, index) =>
          `(${row
            .map((_, column) => '$' + (index * row.length + column + 1))
            .join(', ')})`,
      );
      await client.query(
        `INSERT INTO ${qualified} VALUES ${values.join(', ')}`,
        pending.flat(),
      );
      pending.length = 0;
    }
    let count = 0;
    let decodedBytes = 0;
    for await (const row of rows) {
      count++;
      if (count > expectedRows || row.length !== columns.length) {
        throw new Error(
          'PostgreSQL output rows do not match the candidate manifest.',
        );
      }
      for (const value of row) {
        if (value !== null) decodedBytes += Buffer.byteLength(value);
      }
      if (decodedBytes > maxDecodedBytes) {
        throw new Error('Decoded PostgreSQL output exceeded the byte limit.');
      }
      pending.push([String(count), ...row]);
      if (pending.length === writeBatchRows) await flush();
    }
    if (count !== expectedRows) {
      throw new Error(
        'PostgreSQL output row count does not match the candidate manifest.',
      );
    }
    if (pending.length) await flush();
    await refreshDeadline();
    await client.query(
      `INSERT INTO ${receiptTable} (run_id, artifact_sha256, output_table, row_count) VALUES ($1, $2, $3, $4)`,
      [runId, sha256, table, count],
    );
    commitRequested = true;
    await client.query('COMMIT');
    completed = true;
    return { table, sha256, rows: count };
  } catch (error) {
    const cause = connectionError ?? error;
    if (!commitRequested || Date.now() >= deadline) throw cause;
    client.removeListener('error', onError);
    client.release(true);
    released = true;
    const receipt = { table, sha256, rows: expectedRows };
    const verified = await verifyPipelinePostgresReceipt(pool, runId, {
      ...receipt,
      database: destination.database,
      schema: destination.schema,
    }).catch(() => false);
    if (!verified) throw cause;
    return receipt;
  } finally {
    if (!released) {
      client.removeListener('error', onError);
      client.release(!completed);
    }
  }
}
