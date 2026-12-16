import { open, unlink } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { PostgresStrategy } from '../database-strategies/postgres.strategy';

const cursorBatchRows = 64;
const maxRowBytes = 64 * 1024;
const maxSourceColumns = 32;
const strategy = new PostgresStrategy();

const builtInTypes = new Map<string, string>([
  ['bool', 'BOOLEAN'],
  ['int2', 'SMALLINT'],
  ['int4', 'INTEGER'],
  ['int8', 'BIGINT'],
  ['text', 'VARCHAR'],
  ['varchar', 'VARCHAR'],
  ['bpchar', 'VARCHAR'],
  ['uuid', 'UUID'],
  ['date', 'DATE'],
  ['timestamp', 'TIMESTAMP'],
  ['timestamptz', 'TIMESTAMPTZ'],
]);

type SourceTable = { schema: string; table: string };

type CatalogColumn = {
  relationId: string;
  columnName: string;
  typeName: string;
  typeSchema: string;
  formattedType: string;
  primaryPosition: number | null;
  notNull: boolean;
};

export type PipelinePostgresSourceSchema = {
  relationId: string;
  columns: { name: string; type: string }[];
  primaryKey: string[];
  notNullColumns?: string[];
};

export type PipelinePostgresCursor = {
  timestamp: string;
  primaryKey: string[];
};

type IncrementalSnapshot = {
  watermarkColumn: string;
  lookbackSeconds: number;
  cursor: PipelinePostgresCursor | null;
  window?: { start?: Date; end: Date };
};

const incrementalKeyTypes = new Set(['SMALLINT', 'INTEGER', 'BIGINT', 'UUID']);

export function supportsPipelinePostgresWatermark(
  schema: PipelinePostgresSourceSchema,
  column: string,
) {
  const types = new Map(schema.columns.map(({ name, type }) => [name, type]));
  return (
    types.get(column) === 'TIMESTAMPTZ' &&
    (schema.notNullColumns?.includes(column) ?? true) &&
    schema.primaryKey.length > 0 &&
    schema.primaryKey.every((key) =>
      incrementalKeyTypes.has(types.get(key) ?? ''),
    )
  );
}

export function comparePipelinePostgresSchema(
  expected: PipelinePostgresSourceSchema,
  current: PipelinePostgresSourceSchema,
) {
  const oldColumns = new Map(
    expected.columns.map(({ name, type }) => [name, type]),
  );
  const newColumns = new Map(
    current.columns.map(({ name, type }) => [name, type]),
  );
  const removed = expected.columns.filter(({ name }) => !newColumns.has(name));
  const added = current.columns.filter(({ name }) => !oldColumns.has(name));
  const changed = expected.columns.flatMap(({ name, type }) => {
    const actual = newColumns.get(name);
    return actual && actual !== type ? [{ name, expected: type, actual }] : [];
  });
  const primaryKeyChanged =
    expected.primaryKey.length !== current.primaryKey.length ||
    expected.primaryKey.some((key, index) => key !== current.primaryKey[index]);
  const tableReplaced = expected.relationId !== current.relationId;
  const reordered =
    current.columns.length === expected.columns.length &&
    current.columns.some(
      ({ name }, index) => name !== expected.columns[index].name,
    );
  const nullabilityChanged = current.columns
    .filter(
      ({ name }) =>
        oldColumns.has(name) &&
        expected.notNullColumns &&
        current.notNullColumns &&
        expected.notNullColumns.includes(name) !==
          current.notNullColumns.includes(name),
    )
    .map(({ name }) => name);
  return {
    compatible:
      !removed.length &&
      !added.length &&
      !changed.length &&
      !nullabilityChanged.length &&
      !primaryKeyChanged &&
      !tableReplaced &&
      !reordered,
    removed,
    added,
    changed,
    nullabilityChanged,
    primaryKeyChanged,
    tableReplaced,
    reordered,
  };
}

type SnapshotBudget = {
  deadline: number;
  maxRows: number;
  maxBytes: number;
  checkActive: () => Promise<void>;
  incremental?: IncrementalSnapshot;
};

type SourceFailure =
  | 'SOURCE_SCHEMA_CHANGED'
  | 'SOURCE_ROW_LIMIT'
  | 'SOURCE_BYTE_LIMIT'
  | 'SOURCE_TIMEOUT'
  | 'SOURCE_INTERVAL_BEFORE_CHECKPOINT';

export class PipelinePostgresSourceError extends Error {
  constructor(
    readonly code: SourceFailure,
    message: string,
  ) {
    super(message);
    this.name = 'PipelinePostgresSourceError';
  }
}

function validateSourceTable(ref: SourceTable) {
  for (const identifier of [ref.schema, ref.table]) {
    if (
      Buffer.byteLength(identifier) < 1 ||
      Buffer.byteLength(identifier) > 63 ||
      identifier.includes('\u0000')
    ) {
      throw new PipelinePostgresSourceError(
        'SOURCE_SCHEMA_CHANGED',
        'Invalid source table name.',
      );
    }
  }
  if (ref.schema.startsWith('pg_') || ref.schema === 'information_schema') {
    throw new PipelinePostgresSourceError(
      'SOURCE_SCHEMA_CHANGED',
      'Select a table in an application schema.',
    );
  }
}

function sourceName(ref: SourceTable) {
  validateSourceTable(ref);
  return strategy.quoteTable(ref.schema, ref.table);
}

function duckDbType(column: CatalogColumn) {
  if (column.typeSchema === 'pg_catalog') {
    const simple = builtInTypes.get(column.typeName);
    if (simple) return simple;
    const decimal = /^numeric\((\d+),(\d+)\)$/.exec(column.formattedType);
    if (column.typeName === 'numeric' && decimal) {
      const precision = Number(decimal[1]);
      const scale = Number(decimal[2]);
      if (precision <= 38 && scale <= precision)
        return `DECIMAL(${precision},${scale})`;
    }
  }
  throw new PipelinePostgresSourceError(
    'SOURCE_SCHEMA_CHANGED',
    `Unsupported source type for ${column.columnName} (${column.formattedType}).`,
  );
}

async function refreshStatementDeadline(
  client: PoolClient,
  deadline: number,
  statementLimitMs: number,
) {
  const remaining = Math.floor(
    Math.min(deadline - Date.now(), statementLimitMs),
  );
  if (remaining < 1) {
    throw new PipelinePostgresSourceError(
      'SOURCE_TIMEOUT',
      'The PostgreSQL source deadline expired.',
    );
  }
  await client.query(
    "SELECT pg_catalog.set_config('statement_timeout', $1, true)",
    [`${remaining}ms`],
  );
}

async function withSourceSnapshot<T>(
  pool: Pool,
  deadline: number,
  operation: (
    client: PoolClient,
    refreshDeadline: () => Promise<void>,
  ) => Promise<T>,
) {
  const client = await pool.connect();
  const {
    query_timeout: readTimeoutMs,
    statement_timeout: statementTimeoutMs,
  } = pool.options;
  // Let PostgreSQL stop a blocked statement before pg's client-side read timer fires.
  const serverReadLimit = readTimeoutMs
    ? Math.max(1, readTimeoutMs - Math.min(1_000, readTimeoutMs / 10))
    : Infinity;
  const statementLimit = Math.min(
    statementTimeoutMs || Infinity,
    serverReadLimit,
  );
  const refreshDeadline = () =>
    refreshStatementDeadline(client, deadline, statementLimit);
  let completed = false;
  let connectionError: Error | undefined;
  const onError = (error: Error) => {
    connectionError = error;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await refreshDeadline();
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL datestyle TO 'ISO, YMD'");
    const result = await operation(client, refreshDeadline);
    await client.query('COMMIT');
    completed = true;
    return result;
  } catch (error) {
    const cause = connectionError ?? error;
    if (
      cause instanceof Error &&
      ((cause as NodeJS.ErrnoException).code === '57014' ||
        cause.message === 'Query read timeout')
    ) {
      throw new PipelinePostgresSourceError(
        'SOURCE_TIMEOUT',
        'The PostgreSQL source timed out.',
      );
    }
    throw cause;
  } finally {
    client.removeListener('error', onError);
    client.release(!completed);
  }
}

async function loadSourceSchema(client: PoolClient, ref: SourceTable) {
  // Resolve bound inputs through PostgreSQL before quoting catalog identifiers.
  const {
    rows: [relation],
  } = await client.query<SourceTable & { relationId: string }>(
    `SELECT c.oid::text AS "relationId", n.nspname AS schema, c.relname AS "table"
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = pg_catalog.format('%I.%I', $1::text, $2::text)::pg_catalog.regclass`,
    [ref.schema, ref.table],
  );
  if (
    !relation ||
    relation.schema !== ref.schema ||
    relation.table !== ref.table
  ) {
    throw new PipelinePostgresSourceError(
      'SOURCE_SCHEMA_CHANGED',
      'The PostgreSQL source table is unavailable.',
    );
  }
  const sqlName = sourceName(relation);
  await client.query(`LOCK TABLE ONLY ${sqlName} IN ACCESS SHARE MODE`);
  const snapshot = await client.query<CatalogColumn>(
    `SELECT c.oid::text AS "relationId", a.attname AS "columnName", t.typname AS "typeName",
      tn.nspname AS "typeSchema", pg_catalog.format_type(t.oid, a.atttypmod) AS "formattedType",
      pk.position::int AS "primaryPosition", a.attnotnull AS "notNull"
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
    LEFT JOIN LATERAL (
      SELECT k.position
      FROM pg_catalog.pg_index i,
        pg_catalog.unnest(i.indkey) WITH ORDINALITY AS k(attnum, position)
      WHERE i.indrelid = c.oid AND i.indisprimary
        AND k.position <= i.indnkeyatts AND k.attnum = a.attnum
    ) pk ON true
    WHERE c.oid = $1::oid AND c.relkind = 'r'
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_locks l
        WHERE l.locktype = 'relation' AND l.relation = c.oid
          AND l.pid = pg_catalog.pg_backend_pid()
          AND l.mode = 'AccessShareLock' AND l.granted
      )
    ORDER BY a.attnum
    LIMIT ${maxSourceColumns + 1}`,
    [relation.relationId],
  );
  if (!snapshot.rows.length || snapshot.rows.length > maxSourceColumns) {
    throw new PipelinePostgresSourceError(
      'SOURCE_SCHEMA_CHANGED',
      'The PostgreSQL source table is unavailable or too wide.',
    );
  }
  const primaryKey = snapshot.rows
    .filter((column) => column.primaryPosition !== null)
    .sort((left, right) => left.primaryPosition! - right.primaryPosition!)
    .map((column) => column.columnName);
  if (!primaryKey.length) {
    throw new PipelinePostgresSourceError(
      'SOURCE_SCHEMA_CHANGED',
      'The PostgreSQL source needs a primary key for repeatable ordering.',
    );
  }
  return {
    sqlName,
    schema: {
      relationId: snapshot.rows[0].relationId,
      columns: snapshot.rows.map((column) => ({
        name: column.columnName,
        type: duckDbType(column),
      })),
      primaryKey,
      notNullColumns: snapshot.rows
        .filter((column) => column.notNull)
        .map((column) => column.columnName),
    },
  };
}

export function inspectPipelinePostgresSource(
  pool: Pool,
  ref: SourceTable,
  deadline: number,
) {
  validateSourceTable(ref);
  return withSourceSnapshot(
    pool,
    deadline,
    async (client) => (await loadSourceSchema(client, ref)).schema,
  );
}

export async function stagePipelinePostgresSource(
  pool: Pool,
  ref: SourceTable,
  expected: PipelinePostgresSourceSchema,
  destination: string,
  budget: SnapshotBudget,
) {
  if (
    !Number.isSafeInteger(budget.maxRows) ||
    budget.maxRows < 1 ||
    !Number.isSafeInteger(budget.maxBytes) ||
    budget.maxBytes < 1
  ) {
    throw new RangeError('Invalid PostgreSQL source budget.');
  }
  validateSourceTable(ref);
  const file = await open(destination, 'wx');
  let complete = false;
  try {
    const result = await withSourceSnapshot(
      pool,
      budget.deadline,
      async (client, refreshDeadline) => {
        const { sqlName, schema: current } = await loadSourceSchema(
          client,
          ref,
        );
        if (!comparePipelinePostgresSchema(expected, current).compatible) {
          throw new PipelinePostgresSourceError(
            'SOURCE_SCHEMA_CHANGED',
            'The source table or column structure changed.',
          );
        }
        const columns = current.columns.map(({ name }) =>
          strategy.quoteIdentifier(name),
        );
        const ordered = current.primaryKey.map((name) =>
          strategy.quoteIdentifier(name),
        );
        const incremental = budget.incremental;
        const cursor = incremental
          ? await readNextCursor(
              client,
              sqlName,
              current,
              incremental,
              refreshDeadline,
            )
          : undefined;
        const watermark = incremental
          ? strategy.quoteIdentifier(incremental.watermarkColumn)
          : undefined;
        const lookback = incremental?.cursor;
        const predicate: string[] = [];
        const filters: (number | string)[] = [];
        if (lookback) {
          filters.push(lookback.timestamp, incremental.lookbackSeconds);
          predicate.push(
            `${watermark} >= $1::timestamptz - $2::int * interval '1 second'`,
          );
        }
        if (incremental?.window?.start) {
          predicate.push(
            `${watermark} >= $${filters.push(incremental.window.start.toISOString())}::timestamptz`,
          );
        }
        if (incremental?.window) {
          predicate.push(
            `${watermark} < $${filters.push(incremental.window.end.toISOString())}::timestamptz`,
          );
        }
        await refreshDeadline();
        await client.query(
          `DECLARE pipeline_source NO SCROLL CURSOR FOR
        SELECT CASE WHEN pg_catalog.octet_length(line) <= ${maxRowBytes} THEN line END AS line
        FROM (
          SELECT pg_catalog.row_to_json(source_row)::text AS line
          FROM (
            SELECT ${columns.join(', ')} FROM ONLY ${sqlName}
            ${predicate.length ? 'WHERE ' + predicate.join(' AND ') : ''}
            ORDER BY ${ordered.join(', ')} LIMIT ${budget.maxRows + 1}
          ) source_row
        ) bounded`,
          filters,
        );
        let bytes = 0;
        let rows = 0;
        for (;;) {
          await budget.checkActive();
          await refreshDeadline();
          const batch = await client.query<{ line: string | null }>(
            `FETCH FORWARD ${cursorBatchRows} FROM pipeline_source`,
          );
          if (!batch.rows.length) break;
          rows += batch.rows.length;
          if (rows > budget.maxRows) {
            throw new PipelinePostgresSourceError(
              'SOURCE_ROW_LIMIT',
              'The PostgreSQL source exceeded the row budget.',
            );
          }
          const lines = batch.rows.map(({ line }) => {
            if (line === null) {
              throw new PipelinePostgresSourceError(
                'SOURCE_BYTE_LIMIT',
                'A PostgreSQL source row exceeded the per-row byte budget.',
              );
            }
            return line;
          });
          const block = Buffer.from(lines.join('\n') + '\n');
          bytes += block.length;
          if (bytes > budget.maxBytes) {
            throw new PipelinePostgresSourceError(
              'SOURCE_BYTE_LIMIT',
              'The PostgreSQL source exceeded the file byte budget.',
            );
          }
          await file.writeFile(block);
          if (batch.rows.length < cursorBatchRows) break;
        }
        return {
          rows,
          bytes,
          columns: current.columns,
          ...(cursor !== undefined ? { cursor } : {}),
        };
      },
    );
    complete = true;
    return result;
  } finally {
    try {
      await file.close();
    } finally {
      if (!complete) await unlink(destination);
    }
  }
}

async function readNextCursor(
  client: PoolClient,
  sqlName: string,
  schema: PipelinePostgresSourceSchema,
  incremental: IncrementalSnapshot,
  refreshDeadline: () => Promise<void>,
): Promise<PipelinePostgresCursor | null> {
  const { watermarkColumn, cursor, window } = incremental;
  if (!supportsPipelinePostgresWatermark(schema, watermarkColumn)) {
    throw new PipelinePostgresSourceError(
      'SOURCE_SCHEMA_CHANGED',
      'Incremental sources need a non-null TIMESTAMPTZ watermark and integer or UUID primary keys.',
    );
  }
  const watermark = strategy.quoteIdentifier(watermarkColumn);
  const keys = schema.primaryKey.map((name) => strategy.quoteIdentifier(name));
  await refreshDeadline();
  const nonFinite = await client.query(
    `SELECT 1 FROM ONLY ${sqlName} WHERE ${watermark} IN ('-infinity'::timestamptz, 'infinity'::timestamptz) LIMIT 1`,
  );
  if (nonFinite.rows.length) {
    throw new PipelinePostgresSourceError(
      'SOURCE_SCHEMA_CHANGED',
      'Incremental sources need finite watermark values.',
    );
  }
  const order = [watermark, ...keys];
  const base = cursor ? [cursor.timestamp, ...cursor.primaryKey] : [];
  const parameters = base.map((_, index) => '$' + (index + 1)).join(', ');
  const predicates: string[] = [];
  if (cursor) predicates.push(`(${order.join(', ')}) > (${parameters})`);
  if (window) {
    const end = window.end.toISOString();
    if (cursor) {
      await refreshDeadline();
      const eligible = await client.query<{ valid: boolean }>(
        'SELECT $1::timestamptz < $2::timestamptz AS valid',
        [cursor.timestamp, end],
      );
      if (!eligible.rows[0]?.valid) {
        throw new PipelinePostgresSourceError(
          'SOURCE_INTERVAL_BEFORE_CHECKPOINT',
          'The pipeline already covers data beyond the end of this scheduled interval.',
        );
      }
    }
    predicates.push(`${watermark} < $${base.push(end)}::timestamptz`);
  }
  if (window?.start)
    predicates.push(
      `${watermark} >= $${base.push(window.start.toISOString())}::timestamptz`,
    );
  await refreshDeadline();
  const found = await client.query<PipelinePostgresCursor>(
    `SELECT ${watermark}::text AS "timestamp",
        ARRAY[${keys.map((key) => key + '::text').join(', ')}] AS "primaryKey"
      FROM ONLY ${sqlName}
      ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''}
      ORDER BY ${order.map((column) => column + ' DESC').join(', ')} LIMIT 1`,
    base,
  );
  return found.rows[0] ?? cursor;
}
