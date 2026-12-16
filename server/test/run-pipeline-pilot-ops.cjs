const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const policy = require('../workers/pipelines/pilot-policy.json');

const [apiImage, workerImage, outputPath, recoveryReport] = process.argv.slice(2);
assert.ok(apiImage && workerImage && outputPath && recoveryReport,
  'Usage: node server/test/run-pipeline-pilot-ops.cjs API_IMAGE WORKER_IMAGE NEW_OUTPUT_DIR RECOVERY_SUMMARY');
const root = resolve(__dirname, '../..');
const out = resolve(root, outputPath);
const relativeOutput = relative(join(root, 'output'), out);
assert.ok(relativeOutput && !isAbsolute(relativeOutput) && relativeOutput !== '..' && !relativeOutput.startsWith('..' + sep));
mkdirSync(out);
const log = join(out, 'commands.log');
const project = 'data-explorer-g3-policy-' + randomUUID().slice(0, 8);
const env = { ...process.env, PIPELINE_API_IMAGE: apiImage, PIPELINE_WORKER_IMAGE: workerImage };
const ops = join(root, 'server/workers/pipelines/pilot-ops.cjs');
const evidence = { project, stages: [], retention: null, cleanup: null };
const composeFiles = [
  'server/test/compose.e2e.yml', 'server/test/compose.pipelines-postgres.e2e.yml',
  'server/test/compose.pipelines-runtime.e2e.yml', 'server/test/compose.pipelines-t11.e2e.yml',
];

function invoke(program, args, expected = 0) {
  const process = spawnSync(program, args, {
    cwd: root, env, encoding: 'utf8', timeout: 150000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  const stdout = process.stdout ?? '';
  const stderr = process.stderr ?? '';
  appendFileSync(log, [program + ' ' + args.join(' '), stdout, stderr].filter(Boolean).join('\n') + '\n');
  if (process.error) throw process.error;
  assert.equal(process.status, expected, (stderr || stdout).slice(-1800));
  return stdout.trim();
}

const context = invoke('docker', ['context', 'show']);
assert.match(invoke('docker', ['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}']), /^(npipe|unix):\/\//);
const docker = (...args) => invoke('docker', ['--context', context, ...args]);
const compose = (...args) => docker('compose', '--project-name', project, ...composeFiles.flatMap((file) => ['-f', file]), ...args);
const psql = (sql) => compose('exec', '-T', 'postgres', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'e2e', '-d', 'data_explorer_e2e', '-c', sql);

async function until(check, label) {
  const deadline = Date.now() + 25000;
  do {
    if (check()) return;
    await wait(300);
  } while (Date.now() < deadline);
  throw new Error('Fixture deadline: ' + label);
}

function snapshot(stage, severity, signal) {
  const status = { ok: 0, warning: 2, critical: 3 };
  const result = JSON.parse(invoke(process.execPath, [ops, 'monitor-compose', project], status[severity]));
  assert.equal(result.severity, severity);
  for (const alert of result.alerts) {
    assert.equal(alert.severity, alert.id === signal ? severity : 'ok', alert.id + ' at ' + stage);
  }
  evidence.stages.push({ stage, ...result });
}

async function queuePressure() {
  const [actor, source, output, pipeline, run] = Array.from({ length: 5 }, () => randomUUID());
  const graph = JSON.stringify({ format: 1, steps: [
    { id: 'source', kind: 'source', datasetId: source },
    { id: 'output', kind: 'output', input: 'source', datasetId: output },
  ] });
  const lockName = 'g3-pilot-queue-fixture';
  const findLock = "application_name='" + lockName + "'";
  compose('exec', '-d', '-T', '-e', 'PGAPPNAME=' + lockName, 'postgres', 'psql', '-XqAt',
    '-U', 'e2e', '-d', 'data_explorer_e2e', '-c',
    'SELECT pg_advisory_lock(2026121302); SELECT pg_sleep(75);');
  try {
    await until(() => psql("SELECT EXISTS (SELECT 1 FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE locktype='advisory' AND granted AND " + findLock + ')') === 't',
      'worker admission lock');
    psql([
      'BEGIN;',
      'INSERT INTO "User" (id,email,"updatedAt") VALUES (' + "'" + actor + "','g3-queue@example.test',now());",
      'INSERT INTO "PipelineDataset" (id,name,kind,"ownerId") VALUES ' +
        "('" + source + "','Ops source','SAMPLE_ORDERS','" + actor + "'),('" + output + "','Ops output','PARQUET_OUTPUT','" + actor + "');",
      'INSERT INTO "Pipeline" (id,name,draft,"ownerId","updatedAt") VALUES ' +
        "('" + pipeline + "','Ops queue','" + graph + "','" + actor + "',now());",
      'INSERT INTO "PipelineVersion" ("pipelineId",revision,graph) VALUES ' +
        "('" + pipeline + "',1,'" + graph + "');",
      'INSERT INTO "PipelineRun" (id,"pipelineId",revision,"requestedBy","idempotencyKey","createdAt") VALUES ' +
        "('" + run + "','" + pipeline + "',1,'" + actor + "','" + run + "',clock_timestamp()-interval '65 seconds');",
      'COMMIT;',
    ].join('\n'));
    snapshot('queue-warning', 'warning', 'queue-age');
    psql('UPDATE "PipelineRun" SET "createdAt"=clock_timestamp()-interval \'185 seconds\' WHERE id=\'' + run + '\'');
    snapshot('queue-critical', 'critical', 'queue-age');
  } finally {
    psql('SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE ' + findLock);
  }
  await until(() => psql('SELECT status FROM "PipelineRun" WHERE id=\'' + run + '\'') === 'SUCCEEDED', 'queue drained through the worker');
  snapshot('queue-recovered', 'ok');
}

const holdMemory = [
  "const fs = require('node:fs'); const held = []; const base = process.argv[1];",
  "const control = base + '.target'; const ready = base + '.ready';",
  "const max = Number(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8'));",
  "if (max !== 512 * 1024 * 1024) throw Error('Unexpected fixture budget');",
  'let last = 0;',
  'setInterval(() => {',
  "  if (!fs.existsSync(control)) return;",
  "  const target = Number(fs.readFileSync(control, 'utf8'));",
  "  if (target === 0) { fs.unlinkSync(control); if (fs.existsSync(ready)) fs.unlinkSync(ready); process.exit(0); }",
  "  if (![84, 93].includes(target) || target === last) return;",
  "  while (Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8')) < max * target / 100) {",
  '    held.push(Buffer.alloc(1024 * 1024, 17));',
  '  }',
  '  last = target; fs.writeFileSync(ready, String(target));',
  '}, 100);',
  'setTimeout(() => process.exit(1), 75000);',
].join('\n');

async function memoryPressure(service, signal) {
  const base = '/tmp/' + project + '-' + service;
  const node = (...args) => compose('exec', '-T', service, 'node', ...args);
  const set = (target) => node('-e', "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", base + '.target', String(target));
  const read = () => node('-e', "const fs=require('node:fs'); if(fs.existsSync(process.argv[1])) console.log(fs.readFileSync(process.argv[1], 'utf8'))", base + '.ready');
  compose('exec', '-d', '-T', service, 'node', '-e', holdMemory, base);
  try {
    for (const [target, severity] of [[84, 'warning'], [93, 'critical']]) {
      set(target);
      await until(() => read() === String(target), signal + ' pressure ready');
      snapshot(signal + '-' + severity, severity, signal);
    }
  } finally {
    set(0);
  }
  await until(() => !read(), signal + ' filler exited');
  await until(() => {
    const current = Number(compose('exec', '-T', service, 'cat', '/sys/fs/cgroup/memory.current'));
    return current < 512 * 1024 * 1024 * policy.alert.memoryPercent.warning / 100;
  }, signal + ' memory freed');
  const oom = compose('exec', '-T', service, 'cat', '/sys/fs/cgroup/memory.events');
  assert.match(oom, /^oom_kill 0$/m);
  snapshot(signal + '-recovered', 'ok');
}

function diskPressure() {
  const control = [
    "const fs = require('node:fs'); const root = '/var/lib/data-explorer/pipelines';",
    "const file = root + '/pilot-ops-fixture-pressure'; const percent = Number(process.argv[1]);",
    'const initial = fs.statfsSync(root);',
    "if (initial.type !== 0x01021994 || initial.blocks * initial.bsize !== 8 * 1024 * 1024) throw Error('Expected the bounded fixture tmpfs');",
    'if (fs.existsSync(file)) fs.unlinkSync(file);',
    'if (percent === 0) process.exit(0);',
    'const stats = fs.statfsSync(root);',
    'const needed = (Math.ceil(stats.blocks * percent / 100) - (stats.blocks - stats.bavail)) * stats.bsize;',
    "if (needed <= 0) throw Error('No room for the fixture');",
    "fs.writeFileSync(file, Buffer.alloc(needed, 1), { flag: 'wx' });",
  ].join('\n');
  const set = (percent) => compose('exec', '-T', 'pipeline-worker', 'node', '-e', control, String(percent));
  try {
    set(84);
    snapshot('artifact-disk-warning', 'warning', 'artifact-disk');
    set(94);
    snapshot('artifact-disk-critical', 'critical', 'artifact-disk');
  } finally {
    set(0);
  }
  snapshot('artifact-disk-recovered', 'ok');
}

function retentionCheck() {
  const report = JSON.parse(readFileSync(resolve(root, recoveryReport), 'utf8'));
  assert.equal(report.status, 'VERIFIED_LOCAL');
  assert.ok(report.restoreWithVerificationMs > 0 && report.restoreWithVerificationMs <= policy.backup.rtoMinutes * 60000);
  const date = Date.parse('2026-12-15T12:00:00Z');
  const time = (hours) => new Date(date - hours * 3600000).toISOString();
  const complete = (id, hours) => ({ id, capturedAt: time(hours), archives: report.backup });
  const inventory = { points: [
    complete('latest', 5),
    { ...complete('last-restored', 16), restore: { status: 'restored', verifiedAt: time(10), archives: report.backup } },
    complete('expired', 24 * 16),
    { ...complete('partial', 24 * 16), archives: report.backup.slice(0, 2) },
  ] };
  const path = join(out, 'retention-fixture.json');
  writeFileSync(path, JSON.stringify(inventory), { flag: 'wx' });
  const plan = JSON.parse(invoke(process.execPath, [ops, 'retention', path, time(0)]));
  assert.equal(plan.latestCompleteWithinRpo, true);
  assert.equal(plan.verifiedPointWithinRpo, true);
  assert.deepEqual(Object.fromEntries(plan.decisions.map(({ id, decision }) => [id, decision])),
    { latest: 'keep', 'last-restored': 'keep', partial: 'hold', expired: 'eligible' });
  evidence.retention = { restoreWithVerificationMs: report.restoreWithVerificationMs, policy: policy.backup, plan };
}

async function rehearsal() {
  let ownsProject = false;
  try {
    evidence.images = [apiImage, workerImage].map((image) => ({
      image, id: docker('image', 'inspect', image, '--format', '{{.Id}}'),
    }));
    const filter = 'label=com.docker.compose.project=' + project;
    assert.equal(docker('ps', '-aq', '--filter', filter), '');
    assert.equal(docker('network', 'ls', '--quiet', '--filter', filter), '');
    assert.equal(docker('volume', 'ls', '--quiet', '--filter', filter), '');
    compose('config', '--quiet');
    ownsProject = true;
    compose('up', '--detach', '--wait', '--wait-timeout', '120', '--pull', 'never', 'pipeline-api', 'pipeline-worker');
    snapshot('baseline', 'ok');
    await queuePressure();
    await memoryPressure('pipeline-api', 'api-memory');
    await memoryPressure('pipeline-worker', 'worker-memory');
    diskPressure();
    retentionCheck();
    compose('exec', '-T', 'pipeline-api', 'wget', '--quiet', '--spider', 'http://127.0.0.1:3001/api/health/ready');
    evidence.status = 'VERIFIED_LOCAL';
  } catch (error) {
    evidence.error = error.message;
    process.exitCode = 1;
  } finally {
    if (ownsProject) {
      if (evidence.error) {
        try {
          compose('logs', '--no-color', '--tail', '32', 'pipeline-api', 'pipeline-worker');
        } catch (error) {
          evidence.diagnosticsError = error.message;
        }
      }
      try {
        compose('down', '--volumes', '--remove-orphans');
        const filter = 'label=com.docker.compose.project=' + project;
        evidence.cleanup = [
          docker('ps', '-aq', '--filter', filter),
          docker('network', 'ls', '--quiet', '--filter', filter),
          docker('volume', 'ls', '--quiet', '--filter', filter),
        ].filter(Boolean);
        assert.deepEqual(evidence.cleanup, []);
      } catch (error) {
        evidence.cleanupError = error.message;
        process.exitCode = 1;
      }
    }
    if (process.exitCode) evidence.status = 'FAILED';
    writeFileSync(join(out, 'summary.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify({ status: evidence.status, stages: evidence.stages.length, error: evidence.error, cleanup: evidence.cleanup }));
  }
}

rehearsal();
