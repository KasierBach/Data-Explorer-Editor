const { open, unlink } = require('node:fs/promises');

const maxOutputBytes = 16 * 1024 * 1024;
const scalarTypes = new Set([
  'BOOLEAN',
  'SMALLINT',
  'INTEGER',
  'BIGINT',
  'VARCHAR',
  'UUID',
  'DATE',
  'TIMESTAMP',
  'TIMESTAMPTZ',
]);

function validSourceType(type) {
  if (scalarTypes.has(type)) return true;
  const decimal = /^DECIMAL\((\d+),(\d+)\)$/.exec(type);
  if (!decimal) return false;
  const precision = Number(decimal[1]);
  const scale = Number(decimal[2]);
  return precision >= 1 && precision <= 38 && scale <= precision;
}

function inputRelation(columns) {
  if (!columns) return 'read_parquet(?)';
  if (
    !Array.isArray(columns) ||
    !columns.length ||
    columns.length > 32 ||
    columns.some(
      ({ name, type }) =>
        typeof name !== 'string' ||
        !name ||
        name.includes('\u0000') ||
        !validSourceType(type),
    )
  ) {
    throw new Error('Invalid typed PostgreSQL input columns');
  }
  const literal = (text) => "'" + text.replaceAll("'", "''") + "'";
  const typed = columns.map(
    ({ name, type }) => `${literal(name)}: ${literal(type)}`,
  );
  return `read_json(?, format='newline_delimited', columns={${typed.join(', ')}}, maximum_object_size=65536)`;
}

async function writePostgresRows(connection, tableName, path) {
  if (!/^step_\d+$/.test(tableName))
    throw new Error('Invalid pipeline table name');
  const file = await open(path, 'wx');
  let complete = false;
  try {
    const result = await connection.stream(
      `SELECT COLUMNS(*)::VARCHAR FROM ${tableName}`,
    );
    let bytes = 0;
    for await (const chunk of result.yieldRowsJs()) {
      const encoded = Buffer.from(
        chunk.map((row) => JSON.stringify(row) + '\n').join(''),
      );
      bytes += encoded.length;
      if (bytes > maxOutputBytes)
        throw new Error('PostgreSQL output snapshot exceeded the byte limit');
      await file.writeFile(encoded);
    }
    complete = true;
    return bytes;
  } finally {
    try {
      await file.close();
    } finally {
      if (!complete) await unlink(path);
    }
  }
}

module.exports = { inputRelation, writePostgresRows };
