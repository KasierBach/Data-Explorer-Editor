const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { readdirSync, statSync, writeSync } = require('node:fs');
const { mkdtemp, mkdir, rm, stat } = require('node:fs/promises');
const { cpus, freemem, platform, release, tmpdir, totalmem } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const fixtureSizes = [100_000, 1_000_000];
const repetitions = 3;
const maxRows = 100_000;
const maxBytes = 16 * 1024 * 1024;
const deadlineMs = 30_000;
const referenceSize = 100;
const orders = { id: 'orders', kind: 'source', datasetId: 'orders' };
const products = { id: 'products', kind: 'source', datasetId: 'products' };
const joined = {
  id: 'joined', kind: 'join', input: orders.id, right: products.id,
  leftKey: 'product_id', rightKey: 'product_id',
  mode: 'inner', cardinality: 'many-to-one',
  columns: [{ column: 'category', as: 'category' }],
};
const grouped = {
  id: 'grouped', kind: 'aggregate', input: joined.id, groupBy: ['category'],
  metrics: [
    { as: 'orders', op: 'count' },
    { as: 'amount', op: 'sum', column: 'amount' },
  ],
};
const workloads = {
  copy: [orders, { id: 'output', kind: 'output', input: orders.id }],
  joinGroup: [orders, products, joined, grouped, { id: 'output', kind: 'output', input: grouped.id }],
};

const pathLiteral = (path) => "'" + path.replaceAll('\\', '/').replaceAll("'", "''") + "'";
const rounded = (ms) => Math.round(ms * 100) / 100;

// Preload only in benchmark child processes. Collect metrics without changing the worker payload.
if (require.main !== module) {
  const job = JSON.parse(process.argv[2]);
  const spill = join(job.destination, '..', 'spill');
  const preview = join(job.destination, '..', 'preview.json');
  let sampledPeakSpillBytes = 0;
  const interval = setInterval(() => {
    try {
      const bytes = readdirSync(spill).reduce(
        (sum, name) => sum + statSync(join(spill, name)).size,
        0,
      );
      sampledPeakSpillBytes = Math.max(sampledPeakSpillBytes, bytes);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }, 5).unref();
  process.on('exit', () => {
    clearInterval(interval);
    const { maxRSS, userCPUTime, systemCPUTime } = process.resourceUsage();
    const previewStat = statSync(preview, { throwIfNoEntry: false });
    writeSync(2, JSON.stringify({
      peakRssKiB: maxRSS,
      userCpuMs: userCPUTime / 1000,
      systemCpuMs: systemCPUTime / 1000,
      sampledPeakSpillBytes,
      previewFileTimeMs: previewStat?.mtimeMs ?? null,
    }));
  });
} else {
  benchmark().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

async function measure(files, steps, runDir) {
  const fileBytes = Object.fromEntries(await Promise.all(
    Object.entries(files).map(async ([kind, path]) => [kind, (await stat(path)).size]),
  ));
  if (Object.values(fileBytes).some((bytes) => bytes > maxBytes)) {
    return { fileBytes, outcome: 'EXCEEDS_INPUT_BYTE_CAP', childStarted: false };
  }
  const destination = join(runDir, 'candidate.parquet');
  const job = {
    files, datasets: { orders: 'SAMPLE_ORDERS', products: 'SAMPLE_PRODUCTS' },
    steps, maxRows, destination, deadline: Date.now() + deadlineMs,
  };
  await mkdir(runDir);
  const started = performance.now();
  const startWallTimeMs = Date.now();
  const args = ['--require', __filename, join(__dirname, 'duckdb-job.cjs'), JSON.stringify(job)];
  const { stdout, stderr, code = 0 } = await exec(process.execPath, args, {
    timeout: deadlineMs + 2000, windowsHide: true,
  }).catch((error) => {
    if (error.code !== 1 && error.code !== 124) throw error;
    return error;
  });
  const wallMs = rounded(performance.now() - started);
  const result = stdout ? JSON.parse(stdout) : {};
  const { previewFileTimeMs, ...usage } = JSON.parse(stderr);
  return {
    fileBytes,
    outcome: code === 124 ? 'DEADLINE' : (result.errorCode ?? (code === 1 ? 'NATIVE_EXIT_1' : 'SUCCEEDED')),
    childStarted: true, wallMs, ...usage,
    previewFileReadyMs: previewFileTimeMs === null ? null : rounded(previewFileTimeMs - startWallTimeMs),
    inputRowsPerSecond: result.rows === undefined ? null : Math.round(result.sources[0].rows * 1000 / wallMs),
    ...result,
  };
}

async function verifyResult(connection, file, rows, workload) {
  const amount = `SELECT count(*)::INT, CAST(sum(amount) AS VARCHAR) FROM read_parquet(?)`;
  const count = workload === 'copy' ? amount :
    'SELECT sum(orders)::INT, CAST(sum(amount) AS VARCHAR) FROM read_parquet(?)';
  const totals = await connection.runAndReadAll(count, [file.replaceAll('\\', '/')]);
  assert.deepEqual(totals.getRowsJS(), [[rows, (rows * 5.25).toFixed(2)]]);
}

async function benchmark() {
  const { DuckDBInstance, version } = require('@duckdb/node-api');
  const root = await mkdtemp(join(tmpdir(), 'data-explorer-pl07-benchmark-'));
  const startingFreeRamBytes = freemem();
  const observations = [];
  let engine;
  try {
    engine = await DuckDBInstance.create(':memory:', { threads: '1', memory_limit: '128MB' });
    const connection = await engine.connect();
    try {
      const productsFile = join(root, 'products.parquet');
      await connection.run(
        `COPY (SELECT i::INT AS product_id, (i % 10)::INT AS category
        FROM range(${referenceSize}) AS products(i))
        TO ${pathLiteral(productsFile)} (FORMAT PARQUET)`,
      );
      for (const rows of fixtureSizes) {
        for (const width of ['narrow', 'wide']) {
          const ordersFile = join(root, `${rows}-${width}.parquet`);
          const payload = width === 'wide' ? ", repeat(md5(i::VARCHAR), 16) AS payload" : '';
          await connection.run(
            `COPY (SELECT i::INT AS order_id, (i % ${referenceSize})::INT AS product_id,
            5.25::DECIMAL(12,2) AS amount${payload} FROM range(${rows}) AS orders(i))
            TO ${pathLiteral(ordersFile)} (FORMAT PARQUET, ROW_GROUP_SIZE 4096)`,
          );
          for (const [workload, steps] of Object.entries(workloads)) {
            const files = { SAMPLE_ORDERS: ordersFile };
            if (workload === 'joinGroup') files.SAMPLE_PRODUCTS = productsFile;
            for (let repeat = 1; repeat <= repetitions; repeat++) {
              const runDir = join(root, `${rows}-${width}-${workload}-${repeat}`);
              const observation = await measure(files, steps, runDir);
              if (observation.outcome === 'SUCCEEDED') {
                assert.equal(observation.rows, workload === 'copy' ? rows : 10);
                await verifyResult(connection, join(runDir, 'candidate.parquet'), rows, workload);
              } else if (rows > maxRows && observation.childStarted && width === 'narrow') {
                assert.equal(observation.outcome, 'ROW_LIMIT');
                assert.equal(observation.stepId, orders.id);
              }
              observations.push({ inputRows: rows, width, workload, repeat, ...observation });
              if (observation.childStarted) await rm(runDir, { recursive: true });
            }
          }
        }
      }
    } finally {
      connection.closeSync();
    }
    console.log(JSON.stringify({
      node: process.version, duckdb: version(),
      host: { os: platform(), release: release(), cpu: cpus()[0]?.model,
        logicalCpuCount: cpus().length, ramBytes: totalmem(), startingFreeRamBytes },
      config: {
        maxRows, maxBytes, deadlineMs, threads: 1, engineMemory: '64MB', engineTemp: '16MB',
        repetitions, concurrency: 1, spillSampleMs: 5, generatorMemory: '128MB',
        cache: 'New child each repeat. Host filesystem cache is uncontrolled.',
      },
      observations,
    }, null, 2));
  } finally {
    engine?.closeSync();
    await rm(root, { recursive: true, force: true });
  }
}
