const { performance } = require('node:perf_hooks');
const { inputRelation } = require('./duckdb-postgres.cjs');

const castTypes = {
  decimal: 'DECIMAL(18, 2)',
  integer: 'BIGINT',
  date: 'DATE',
  timestamp: 'TIMESTAMPTZ',
};
const previewRowLimit = 12;
const previewColumnLimit = 16;
const previewByteLimit = 4096;

class StepFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function identifier(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

async function count(conn, from, parameters = []) {
  const result = await conn.runAndReadAll(
    'SELECT count(*) FROM ' + from,
    parameters,
  );
  return Number(result.getRowsJS()[0][0]);
}

async function schema(conn, table) {
  const result = await conn.runAndReadAll('DESCRIBE ' + table);
  return result.getRowsJS().map(([name, type]) => ({ name, type }));
}

function column(table, name) {
  if (
    !table.columns.some(
      (item) => item.name.toLowerCase() === name.toLowerCase(),
    )
  ) {
    throw new StepFailure('SCHEMA_MISMATCH');
  }
  return identifier(name);
}

function requireAliases(table, names) {
  const used = new Set(table.columns.map((item) => item.name.toLowerCase()));
  if (names.some((name) => used.has(name.toLowerCase()))) {
    throw new StepFailure('SCHEMA_MISMATCH');
  }
}

async function preview(conn, table, where = '') {
  const columns = table.columns
    .slice(0, previewColumnLimit)
    .map(({ name, type }) => ({
      name: name.slice(0, 96),
      type: type.slice(0, 96),
    }));
  const values = table.columns
    .slice(0, previewColumnLimit)
    .map(({ name }) => 'CAST(' + identifier(name) + ' AS VARCHAR)');
  const fields = values.map(
    (value) =>
      'CASE WHEN length(' +
      value +
      ') > 96 THEN left(' +
      value +
      ', 96) || chr(8230) ELSE ' +
      value +
      ' END',
  );
  const raw = await conn.runAndReadAll(
    'SELECT ' +
      fields.join(', ') +
      ' FROM ' +
      table.name +
      where +
      ' LIMIT ' +
      previewRowLimit,
  );
  const result = { scope: 'sample', totalRows: table.rows, columns, rows: [] };
  while (
    Buffer.byteLength(JSON.stringify(result)) > previewByteLimit &&
    columns.length > 1
  ) {
    columns.pop();
  }
  for (const row of raw.getRowsJS()) {
    result.rows.push(row.slice(0, columns.length));
    if (Buffer.byteLength(JSON.stringify(result)) > previewByteLimit) {
      result.rows.pop();
      break;
    }
  }
  return result;
}

async function joinPlan(conn, step, left, right, maxRows) {
  const leftKey = column(left, step.leftKey);
  const rightKey = column(right, step.rightKey);
  requireAliases(
    left,
    step.columns.map(({ as }) => as),
  );
  const output = step.columns.map(
    ({ column: name, as }) =>
      'r.' + column(right, name) + ' AS ' + identifier(as),
  );
  if (
    (await count(conn, left.name + ' WHERE ' + leftKey + ' IS NULL')) ||
    (await count(conn, right.name + ' WHERE ' + rightKey + ' IS NULL'))
  ) {
    throw new StepFailure('MISSING_KEY');
  }
  if (
    step.cardinality !== 'many-to-one' &&
    (await count(
      conn,
      '(SELECT 1 FROM ' +
        left.name +
        ' GROUP BY ' +
        leftKey +
        ' HAVING count(*) > 1)',
    ))
  ) {
    throw new StepFailure('DUPLICATE_KEY');
  }
  if (
    step.cardinality !== 'one-to-many' &&
    (await count(
      conn,
      '(SELECT 1 FROM ' +
        right.name +
        ' GROUP BY ' +
        rightKey +
        ' HAVING count(*) > 1)',
    ))
  ) {
    throw new StepFailure('DUPLICATE_KEY');
  }

  const on = ' ON l.' + leftKey + ' = r.' + rightKey;
  const paired = left.name + ' l JOIN ' + right.name + ' r' + on;
  const matchedRows = await count(
    conn,
    left.name + ' l SEMI JOIN ' + right.name + ' r' + on,
  );
  const unmatchedRows = left.rows - matchedRows;
  const matchedPairs = await count(conn, paired);
  const leftJoin = step.mode === 'left';
  if (matchedPairs + (leftJoin ? unmatchedRows : 0) > maxRows) {
    throw new StepFailure('ROW_LIMIT');
  }
  return {
    sql:
      'SELECT l.*, ' +
      output.join(', ') +
      ' FROM ' +
      (leftJoin
        ? left.name + ' l LEFT JOIN ' + right.name + ' r' + on
        : paired),
    details: {
      matchedRows,
      unmatchedRows,
      matchedPairs,
      rightRows: right.rows,
    },
  };
}

async function transformation(conn, step, input, tables, maxRows) {
  const from = ' FROM ' + input.name;
  switch (step.kind) {
    case 'filter':
      return {
        sql:
          'SELECT *' + from + ' WHERE ' + column(input, 'cancelled') + ' = ?',
        args: [step.equals],
      };
    case 'where':
      return {
        sql:
          'SELECT *' +
          from +
          ' WHERE ' +
          column(input, step.column) +
          (step.op === 'eq'
            ? ' IS NOT DISTINCT FROM ?'
            : ' IS DISTINCT FROM ?'),
        args: [step.value],
      };
    case 'select':
      return {
        sql:
          'SELECT ' +
          step.columns
            .map(
              ({ column: name, as }) =>
                column(input, name) + ' AS ' + identifier(as),
            )
            .join(', ') +
          from,
      };
    case 'cast': {
      const source = column(input, step.column);
      requireAliases(input, [step.as]);
      const cast = 'TRY_CAST(' + source + ' AS ' + castTypes[step.to] + ')';
      const invalid = source + ' IS NOT NULL AND ' + cast + ' IS NULL';
      const rejectedRows = await count(conn, input.name + ' WHERE ' + invalid);
      if (rejectedRows && step.onError === 'fail')
        throw new StepFailure('PARSE_FAILED');
      return {
        sql:
          'SELECT *, ' +
          cast +
          ' AS ' +
          identifier(step.as) +
          from +
          ' WHERE NOT (' +
          invalid +
          ')',
        details: { rejectedRows },
        ...(rejectedRows ? { rejectedPredicate: invalid } : {}),
      };
    }
    case 'dedup': {
      const key = column(input, step.key);
      const order = column(input, step.orderBy);
      if (
        await count(
          conn,
          input.name + ' WHERE ' + key + ' IS NULL OR ' + order + ' IS NULL',
        )
      ) {
        throw new StepFailure('MISSING_KEY');
      }
      if (
        await count(
          conn,
          '(SELECT 1' +
            from +
            ' GROUP BY ' +
            key +
            ', ' +
            order +
            ' HAVING count(*) > 1)',
        )
      ) {
        throw new StepFailure('DUPLICATE_KEY');
      }
      return {
        sql:
          'SELECT *' +
          from +
          ' QUALIFY row_number() OVER (PARTITION BY ' +
          key +
          ' ORDER BY ' +
          order +
          ' DESC) = 1',
      };
    }
    case 'join':
      return joinPlan(conn, step, input, tables.get(step.right), maxRows);
    case 'aggregate': {
      const groups = step.groupBy.map((name) => column(input, name));
      const metrics = step.metrics.map(
        ({ op, column: name, as }) =>
          (op === 'count' ? 'count(*)' : 'sum(' + column(input, name) + ')') +
          ' AS ' +
          identifier(as),
      );
      return {
        sql:
          'SELECT ' +
          [...groups, ...metrics].join(', ') +
          from +
          (groups.length ? ' GROUP BY ' + groups.join(', ') : ''),
      };
    }
    case 'quality': {
      let failed = input.rows < step.minimum;
      if (step.rule === 'notNull') {
        failed =
          (await count(
            conn,
            input.name + ' WHERE ' + column(input, step.column) + ' IS NULL',
          )) > 0;
      }
      if (step.rule === 'unique') {
        const key = column(input, step.column);
        failed =
          (await count(
            conn,
            '(SELECT 1' + from + ' GROUP BY ' + key + ' HAVING count(*) > 1)',
          )) > 0;
      }
      if (failed) throw new StepFailure('QUALITY_FAILED');
      return { alias: input };
    }
    default:
      throw new Error('Unsupported pipeline operation');
  }
}

async function executeSteps(conn, { files, datasets, steps, maxRows, inputColumns = {} }) {
  const tables = new Map();
  const results = [];
  const previews = Object.create(null);
  const rejectedPreviews = Object.create(null);
  let output;
  for (const step of steps) {
    const startedAt = performance.now();
    const input = tables.get(step.input);
    let table = input;
    let details;
    try {
      if (step.kind !== 'output') {
        let plan;
        if (step.kind === 'source') {
          const key = datasets[step.datasetId];
          plan = {
            sql: 'SELECT * FROM ' + inputRelation(inputColumns[key]),
            args: [files[key]],
          };
        } else {
          plan = await transformation(conn, step, input, tables, maxRows);
        }
        details = plan.details;
        if (plan.rejectedPredicate) {
          rejectedPreviews[step.id] = await preview(
            conn, { ...input, rows: details.rejectedRows }, ' WHERE ' + plan.rejectedPredicate,
          );
        }
        if (plan.alias) {
          table = plan.alias;
        } else {
          const name = 'step_' + results.length;
          await conn.run(
            'CREATE TEMP TABLE ' +
              name +
              ' AS SELECT * FROM (' +
              plan.sql +
              ') LIMIT ' +
              (maxRows + 1),
            plan.args,
          );
          const rows = await count(conn, name);
          if (rows > maxRows) throw new StepFailure('ROW_LIMIT');
          table = { name, rows, columns: await schema(conn, name) };
        }
        tables.set(step.id, table);
      } else {
        output = input;
      }
      results.push({
        id: step.id,
        inputRows: input?.rows ?? null,
        outputRows: table.rows,
        elapsedMs: Math.round(performance.now() - startedAt),
        ...details,
      });
      previews[step.id] = await preview(conn, table);
    } catch (error) {
      const code =
        error instanceof StepFailure
          ? error.code
          : /^(Binder|Conversion) Error:/.test(error.message)
            ? 'SCHEMA_MISMATCH'
            : 'DUCKDB_FAILED';
      return { errorCode: code, stepId: step.id };
    }
  }
  return { output, results, previews, rejectedPreviews };
}

module.exports = { executeSteps };
