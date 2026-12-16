const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { open, readdir, statfs, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { JwtService } = require('@nestjs/jwt');
const { Pool } = require('pg');

const base = 'http://pipeline-api:3001/api';
const metadataUrl = 'postgresql://e2e:e2e-local-only@postgres:5432/data_explorer_e2e';
const sourceDatabase = 'data_explorer_pipeline_source';
const artifactRoot = '/var/lib/data-explorer/pipelines';
const size = 8 * 1024 * 1024;
const rows = 12000;
const scenario = process.argv[2];
assert.equal(process.env.PIPELINE_T11_FIXTURE, '1');
assert.equal(process.env.DATABASE_URL, metadataUrl);
assert.equal(process.env.API_PUBLIC_URL, base);
assert.ok(['slow-source', 'disk-full'].includes(scenario));

const metadata = new Pool({ connectionString: metadataUrl, connectionTimeoutMillis: 5000 });
const source = new Pool({
  host: 'pipeline-source', database: sourceDatabase, user: 'e2e',
  password: 'e2e-local-only', ssl: true, connectionTimeoutMillis: 5000,
});
const runsRoot = join(artifactRoot, 'runs');
const faultFile = join(artifactRoot, 't11-fixture-fill');
const probeFile = join(artifactRoot, 't11-fixture-probe');

async function freeBytes() {
  const fs = await statfs(artifactRoot);
  assert.equal(fs.type, 0x01021994, 'Only the isolated tmpfs may be filled');
  assert.equal(fs.bsize * fs.blocks, size, 'Unexpected fixture filesystem size');
  return fs.bsize * fs.bavail;
}

async function fillTmpfs() {
  const bytesBefore = await freeBytes();
  const reserve = 16 * 1024;
  assert.ok(bytesBefore > reserve && bytesBefore <= size);
  const file = await open(faultFile, 'wx');
  try {
    const chunk = Buffer.alloc(256 * 1024, 1);
    let remaining = bytesBefore - reserve;
    while (remaining > 0) {
      const { bytesWritten } = await file.write(chunk, 0, Math.min(remaining, chunk.length));
      assert.ok(bytesWritten > 0);
      remaining -= bytesWritten;
    }
    await file.sync();
  } finally {
    await file.close();
  }
  const bytesAvailable = await freeBytes();
  assert.equal(bytesAvailable, reserve);
  try {
    await assert.rejects(writeFile(probeFile, Buffer.alloc(64 * 1024), { flag: 'wx' }), { code: 'ENOSPC' });
  } finally {
    await unlink(probeFile);
  }
  return { size, bytesBefore, bytesAvailable, probe: 'ENOSPC' };
}

async function until(check, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await check();
    if (value) return value;
    await wait(180);
  } while (Date.now() < deadline);
  throw new Error('Deadline waiting for ' + description);
}

async function run() {
  await freeBytes();
  const user = randomUUID();
  const email = 'pipeline-t11-' + user + '@example.test';
  const token = new JwtService({ secret: 'pipeline-container-fixture-access-secret' }).sign({
    sub: user, email, role: 'user', type: 'access',
  });
  const request = (path, body) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Requested-With': 'XMLHttpRequest',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  async function api(path, body, expected = body === undefined ? 200 : 201) {
    const response = await request(path, body);
    const payload = await response.json();
    assert.equal(response.status, expected, path + ' returned ' + response.status + ' ' + (payload.message ?? ''));
    return payload.data;
  }
  const table = scenario === 'slow-source' ? 't11_slow' : 't11_disk';
  const liveness = [];
  await metadata.query(
    'INSERT INTO "User" (id,email,"isOnboarded","isEmailVerified","legalAcceptedAt","updatedAt") VALUES ($1,$2,true,true,now(),now())',
    [user, email],
  );
  // Both table names are fixed by the fixture scenario above.
  await source.query(
    'CREATE TABLE fixture_input.' + table + ' (id integer PRIMARY KEY, amount numeric(12,2) NOT NULL);' +
    'INSERT INTO fixture_input.' + table + ' SELECT i, 5.25 FROM generate_series(1, ' + rows + ') AS i;' +
    'GRANT SELECT ON fixture_input.' + table + ' TO pipeline_reader;',
  );
  const connection = await api('/connections', {
    name: 'Synthetic T11 source', type: 'postgres', host: 'pipeline-source', port: 5432,
    database: sourceDatabase, username: 'pipeline_reader', password: 'pipeline-reader-fixture',
    tls: true, readOnly: true, allowQueryExecution: true,
  });
  async function probe(stage) {
    const start = performance.now();
    const response = await request('/health/ready');
    assert.equal(response.status, 200);
    await response.body.cancel();
    const readinessMs = Math.round(performance.now() - start);
    const queryStart = performance.now();
    const result = await api('/query', { connectionId: connection.id, sql: 'SELECT 42::integer AS answer', confirmed: true });
    assert.equal(result.rows[0].answer, 42);
    liveness.push({ stage, readinessMs, queryMs: Math.round(performance.now() - queryStart) });
  }
  const dataset = await api('/pipelines/datasets', {
    kind: 'POSTGRES_SOURCE', name: 'Synthetic T11 rows',
    postgres: { connectionId: connection.id, database: sourceDatabase, schema: 'fixture_input', table },
  });
  const output = await api('/pipelines/datasets', { kind: 'PARQUET_OUTPUT', name: 'Synthetic T11 outputs' });
  const pipeline = await api('/pipelines', {
    name: 'T11 ' + scenario,
    graph: { format: 1, steps: [
      { id: 'source', kind: 'source', datasetId: dataset.id },
      { id: 'output', kind: 'output', input: 'source', datasetId: output.id },
    ] },
  });
  const path = '/pipelines/' + pipeline.id;
  const enqueue = () => api(path + '/runs', { revision: 1, idempotencyKey: randomUUID() });
  const current = async (id) => (await metadata.query(
    'SELECT status, "errorCode", "startedAt", "finishedAt", manifest FROM "PipelineRun" WHERE id = $1',
    [id],
  )).rows[0];
  const finished = async (id) => {
    const job = await current(id);
    return job.finishedAt && job;
  };
  const published = '/pipelines/datasets/' + output.id + '/publications/1/download';
  async function publisherHash() {
    const response = await request(published);
    assert.equal(response.status, 200);
    const payload = Buffer.from(await response.arrayBuffer());
    assert.equal(payload.subarray(0, 4).toString(), 'PAR1');
    assert.equal(payload.subarray(-4).toString(), 'PAR1');
    return createHash('sha256').update(payload).digest('hex');
  }
  await api(path + '/versions', { revision: 1 });
  const initial = await enqueue();
  const baseline = await until(() => finished(initial.id), 25000, 'baseline job');
  assert.equal(baseline.status, 'SUCCEEDED', baseline.errorCode ?? 'Baseline failed');
  assert.equal(baseline.manifest.rows, rows);
  await api(path + '/runs/' + initial.id + '/publish', { expectedRevision: 0 });
  const publishedHash = await publisherHash();
  await probe('baseline');

  let disk;
  let job;
  let failed;
  let stagedFiles;
  let blockersAfterFailure;
  const blocker = await source.connect();
  let transaction = false;
  try {
    await blocker.query('BEGIN');
    transaction = true;
    await blocker.query("SET LOCAL idle_in_transaction_session_timeout = '90s'");
    const blockerId = (await blocker.query('SELECT pg_backend_pid() AS id')).rows[0].id;
    const lockedReaders = async () => (await source.query(
      "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND usename='pipeline_reader' AND $1 = ANY(pg_blocking_pids(pid))",
      [blockerId],
    )).rows[0].count;
    await blocker.query('LOCK TABLE fixture_input.' + table + ' IN ACCESS EXCLUSIVE MODE');
    if (scenario === 'disk-full') disk = await fillTmpfs();
    job = await enqueue();
    await until(lockedReaders, 12000, 'source worker blocked on the fixture table');
    assert.equal((await current(job.id)).status, 'RUNNING');
    stagedFiles = await readdir(join(runsRoot, job.id));
    assert.ok(stagedFiles.includes(dataset.id + '.jsonl'), 'The worker never created a staging file');
    await probe('during-fault');
    if (scenario === 'disk-full') {
      assert.equal(await freeBytes(), disk.bytesAvailable);
      await blocker.query('ROLLBACK');
      transaction = false;
    } else {
      for (let tick = 0; tick < 2; tick++) {
        await wait(8000);
        assert.ok(await lockedReaders(), 'The slow source stopped before the expected timeout window');
        await probe('during-fault');
      }
    }
    failed = await until(() => finished(job.id), 60000, 'terminal faulted job');
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.manifest, null);
    const visibleFailure = await api(path + '/runs/' + job.id);
    assert.equal(visibleFailure.status, 'FAILED');
    assert.equal(visibleFailure.errorCode, failed.errorCode);
    assert.equal(visibleFailure.manifest, null);
    await assert.rejects(readdir(join(runsRoot, job.id)), { code: 'ENOENT' });
    // The lock remains held in the slow-source case while we check for leaked server work.
    await wait(1000);
    blockersAfterFailure = await lockedReaders();
    await probe('after-failure');
    assert.equal(await publisherHash(), publishedHash);
  } finally {
    if (transaction) await blocker.query('ROLLBACK').finally(() => blocker.release());
    else blocker.release();
    if (scenario === 'disk-full') {
      await unlink(faultFile).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  if (disk) assert.equal(await freeBytes(), disk.bytesBefore);
  const next = await enqueue();
  const recovery = await until(() => finished(next.id), 25000, 'new successful job');
  assert.equal(recovery.status, 'SUCCEEDED', recovery.errorCode ?? 'Recovery failed');
  assert.equal(recovery.manifest.rows, rows);
  await probe('after-recovery');
  console.log(JSON.stringify({
    scenario, disk, waitedMs: +failed.finishedAt - +failed.startedAt, errorCode: failed.errorCode,
    stagedFileObserved: true, failedDirectoryAbsent: true, blockersAfterFailure,
    previousPublicationPreserved: true, previousPublicationSha256: publishedHash,
    liveness, recovered: recovery.status, recoveredRows: recovery.manifest.rows,
  }));
  assert.equal(failed.errorCode, scenario === 'slow-source' ? 'SOURCE_TIMEOUT' : 'ARTIFACT_STORAGE_FULL');
  assert.equal(blockersAfterFailure, 0, 'A failed job left a blocked PostgreSQL backend behind');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => Promise.all([metadata.end(), source.end()]));
