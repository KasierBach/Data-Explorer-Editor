const { mkdir, stat, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { DuckDBInstance } = require('@duckdb/node-api');
const { executeSteps } = require('./duckdb-steps.cjs');
const { inputRelation, writePostgresRows } = require('./duckdb-postgres.cjs');

const sqlName = (file) =>
  "'" + file.replaceAll('\\', '/').replaceAll("'", "''") + "'";
const forDuckDB = (file) => file.replaceAll('\\', '/');

async function compute({
  files,
  datasets,
  steps,
  maxRows,
  destination,
  inputColumns = {},
  postgresOutput,
  incremental,
}) {
  const spill = join(dirname(destination), 'spill');
  await mkdir(spill);
  const instance = await DuckDBInstance.create(':memory:', {
    threads: '1',
    memory_limit: '64MB',
    max_temp_directory_size: '16MB',
    temp_directory: spill,
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
  });
  try {
    const conn = await instance.connect();
    try {
      const paths = [...new Set(Object.values(files))];
      const dirs = [...paths.map(dirname), dirname(destination)];
      await conn.run(
        'SET allowed_directories = [' +
          dirs.map((dir) => sqlName(forDuckDB(dir) + '/')).join(', ') +
          ']',
      );
      await conn.run('SET enable_external_access = false');
      await conn.run("SET TimeZone = 'UTC'");
      if (incremental) {
        const merged = await mergeSourceSnapshot(
          conn, incremental, files, inputColumns, maxRows, dirname(destination),
        );
        if ('errorCode' in merged) return merged;
        files[incremental.kind] = merged.path;
        delete inputColumns[incremental.kind];
      }
      const sources = [];
      for (const [kind, file] of Object.entries(files)) {
        const count = await conn.runAndReadAll(
          'SELECT count(*)::INT FROM ' + inputRelation(inputColumns[kind]),
          [forDuckDB(file)],
        );
        sources.push({ kind, rows: count.getRowsJS()[0][0] });
      }

      const executed = await executeSteps(conn, {
        files: Object.fromEntries(
          Object.entries(files).map(([kind, file]) => [kind, forDuckDB(file)]),
        ),
        datasets,
        inputColumns,
        steps,
        maxRows,
      });
      if (executed.errorCode) return executed;
      await conn.run(
        'COPY ' +
          executed.output.name +
          ' TO ' +
          sqlName(destination) +
          ' (FORMAT PARQUET)',
      );
      await writeFile(
        join(dirname(destination), 'preview.json'),
        JSON.stringify(executed.previews),
        { flag: 'wx' },
      );
      if (Object.keys(executed.rejectedPreviews).length) {
        await writeFile(
          join(dirname(destination), 'rejected-preview.json'),
          JSON.stringify(executed.rejectedPreviews),
          { flag: 'wx' },
        );
      }
      if (postgresOutput) {
        await writePostgresRows(
          conn,
          executed.output.name,
          join(dirname(destination), 'postgres-output.jsonl'),
        );
      }
      const output = await conn.runAndReadAll(
        'SELECT count(*)::INT FROM read_parquet(?)',
        [forDuckDB(destination)],
      );
      return {
        sources,
        steps: executed.results,
        schema: executed.output.columns,
        rows: output.getRowsJS()[0][0],
        bytes: (await stat(destination)).size,
      };
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function mergeSourceSnapshot(connection, incremental, files, inputColumns, maxRows, jobDir) {
  const { kind, baseline, stepId, primaryKey } = incremental;
  const input = inputRelation(inputColumns[kind]);
  const keys = primaryKey.map((name) => '"' + name.replaceAll('"', '""') + '"');
  const path = join(jobDir, 'source-snapshot.parquet');
  const delta = forDuckDB(files[kind]);
  const select = baseline
    ? `SELECT * FROM ${input}
       UNION ALL
       SELECT previous.* FROM read_parquet(?) previous
       ANTI JOIN ${input} changes USING (${keys.join(', ')})`
    : 'SELECT * FROM ' + input;
  const paths = baseline ? [delta, forDuckDB(baseline), delta] : [delta];
  await connection.run(`CREATE TEMP TABLE merged_source AS
    SELECT * FROM (${select}) AS merged LIMIT ${maxRows + 1}`, paths);
  const count = await connection.runAndReadAll('SELECT count(*)::INT FROM merged_source');
  if (count.getRowsJS()[0][0] > maxRows) return { errorCode: 'ROW_LIMIT', stepId };
  await connection.run(
    `COPY (SELECT * FROM merged_source ORDER BY ${keys.join(', ')})
     TO ${sqlName(path)} (FORMAT PARQUET)`,
  );
  return { path };
}

// Exit even if the supervising worker was terminated while DuckDB was running.
const job = JSON.parse(process.argv[2]);
const remaining = Math.min(30_000, job.deadline - Date.now());
if (!(remaining > 0)) process.exit(124);
const watchdog = setTimeout(() => process.exit(124), remaining);
compute(job)
  .then((result) => process.stdout.write(JSON.stringify(result)))
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(() => clearTimeout(watchdog));
