const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const {
  appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync,
} = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');

const [apiImage, workerImage, outputPath] = process.argv.slice(2);
assert.ok(apiImage && workerImage && outputPath,
  'Usage: node server/test/run-pipeline-restore.cjs API_IMAGE WORKER_IMAGE NEW_OUTPUT_DIRECTORY');
const root = realpathSync(resolve(__dirname, '../..'));
const outputRoot = join(root, 'output');
mkdirSync(outputRoot, { recursive: true });
assert.equal(realpathSync(outputRoot), outputRoot, 'The project output directory must be local');
const reportDir = resolve(root, outputPath);
const relativeReport = relative(outputRoot, reportDir);
assert.ok(relativeReport && !isAbsolute(relativeReport) && relativeReport !== '..' && !relativeReport.startsWith('..' + sep),
  'Use a new evidence directory below this worktree output directory');
assert.equal(realpathSync(dirname(reportDir)), dirname(reportDir), 'Use an existing, resolved parent directory');
mkdirSync(reportDir);
const bundle = join(reportDir, 'backup');
mkdirSync(bundle, { mode: 0o700 });
const log = join(reportDir, 'commands.log');
const pair = randomUUID().slice(0, 8);
const projects = ['data-explorer-g3-recovery-donor-' + pair, 'data-explorer-g3-recovery-restored-' + pair];
const started = new Set();
const archives = ['metadata.dump', 'analytics.dump', 'parquet-volume.tar.gz', 'recovery-point.json'];
const helpers = 'pipeline-g3-restore-' + pair;
const imageEnv = { ...process.env, PIPELINE_API_IMAGE: apiImage, PIPELINE_WORKER_IMAGE: workerImage };
const testFile = join(__dirname, 'pipeline-container-restore.cjs');
const composeFiles = [
  'server/test/compose.e2e.yml',
  'server/test/compose.pipelines-postgres.e2e.yml',
  'server/test/compose.pipelines-runtime.e2e.yml',
];

function invoke(command, args) {
  const result = spawnSync(command, args, {
    cwd: root, env: imageEnv,
    encoding: 'utf8', timeout: 180000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  appendFileSync(log, [command + ' ' + args.join(' '), stdout, stderr].filter(Boolean).join('\n') + '\n');
  if (result.error) throw result.error;
  assert.equal(result.status, 0, command + ' failed: ' + (stderr || stdout).slice(-1200));
  return stdout.trim();
}

function docker(...args) {
  return invoke('docker', ['--context', context, ...args]);
}

function compose(project, ...args) {
  assert.ok(projects.includes(project), 'Compose project must belong to this rehearsal');
  return docker('compose', '--project-name', project, ...composeFiles.flatMap((file) => ['-f', file]), ...args);
}

function pg(project, service, database, sql) {
  return compose(project, 'exec', '-T', service, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'e2e', '-d', database, '-c', sql);
}

function databaseArchive(project, service, database, file, restore) {
  const container = compose(project, 'ps', '--quiet', service);
  assert.match(container, /^[a-f0-9]{12,64}$/);
  const label = docker('inspect', container, '--format', '{{index .Config.Labels "com.docker.compose.project"}}');
  assert.equal(label, project);
  const inContainer = '/tmp/' + helpers + '-' + file;
  const host = join(bundle, file);
  if (restore) {
    docker('cp', host, container + ':' + inContainer);
    compose(project, 'exec', '-T', service, 'pg_restore', '--single-transaction', '--exit-on-error',
      '--no-password', '-U', 'e2e', '-d', database, inContainer);
  } else {
    compose(project, 'exec', '-T', service, 'pg_dump', '--format=custom', '--no-password',
      '-U', 'e2e', '-d', database, '-f', inContainer);
    docker('cp', container + ':' + inContainer, host);
  }
}

function volumeTool(project, readOnly, shellCommand) {
  const volume = project + '_pipeline-artifacts';
  assert.equal(docker('volume', 'inspect', volume,
    '--format', '{{index .Labels "com.docker.compose.project"}}'), project);
  const mounts = [
    'type=volume,source=' + volume + ',target=/artifacts' + (readOnly ? ',readonly' : ''),
    'type=bind,source=' + bundle + ',target=/backup' + (readOnly ? '' : ',readonly'),
  ];
  return docker('run', '--rm', '--pull', 'never', '--network', 'none', '--label',
    'org.data-explorer.restore-helper=' + helpers, '--user', '0:0',
    ...mounts.flatMap((mount) => ['--mount', mount]),
    '--entrypoint', 'sh', apiImage, '-ec', shellCommand);
}

function apiCheck(project, mode) {
  // POSIX bind mounts keep the ownership of the private recovery receipt on the host.
  const reader = mode === 'verify' && process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  const output = compose(project, 'run', '--rm', '--no-deps', '--pull', 'never',
    ...reader,
    '--volume', testFile + ':/app/pipeline-container-restore.cjs:ro',
    '--volume', bundle + ':/backup:ro',
    '--entrypoint', 'node', 'pipeline-smoke', '/app/pipeline-container-restore.cjs', mode);
  return JSON.parse(output.split(/\r?\n/).at(-1));
}

function describeArchive(name) {
  assert.ok(archives.includes(name));
  const file = join(bundle, name);
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= 32 * 1024 * 1024);
  return { name, bytes: stat.size, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}

let context;
const result = { projects, images: [], cleanup: [], backupsRemoved: [] };
const [donor, restored] = projects;
const metaDb = 'data_explorer_e2e';
const targetDb = 'data_explorer_pipeline_target';
const startTimer = performance.now();
try {
  result.repository = {
    branch: invoke('git', ['branch', '--show-current']),
    head: invoke('git', ['rev-parse', 'HEAD']),
  };
  context = invoke('docker', ['context', 'show']);
  const socket = invoke('docker', ['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}']);
  assert.match(socket, /^(npipe|unix):\/\//, 'Use a local Docker socket');
  for (const tag of [apiImage, workerImage]) {
    result.images.push({ tag, id: docker('image', 'inspect', tag, '--format', '{{.Id}}') });
  }
  for (const project of projects) {
    assert.equal(docker('ps', '-a', '--filter', 'label=com.docker.compose.project=' + project, '--quiet'), '');
    assert.equal(docker('volume', 'ls', '--filter', 'label=com.docker.compose.project=' + project, '--quiet'), '');
    assert.equal(docker('network', 'ls', '--filter', 'label=com.docker.compose.project=' + project, '--quiet'), '');
    compose(project, 'config', '--quiet');
  }
  started.add(donor);
  compose(donor, 'up', '--detach', '--wait', '--wait-timeout', '120', '--pull', 'never', 'pipeline-api', 'pipeline-worker');
  const seed = apiCheck(donor, 'seed');
  assert.equal(seed.mode, 'seed');
  writeFileSync(join(bundle, 'recovery-point.json'), JSON.stringify(seed), { flag: 'wx', mode: 0o600 });
  result.baseline = seed.baseline;

  compose(donor, 'stop', 'pipeline-api', 'pipeline-worker');
  const writers = compose(donor, 'ps', '--all', '--quiet', 'pipeline-api', 'pipeline-worker').split(/\r?\n/);
  assert.equal(writers.length, 2);
  assert.deepEqual(docker('inspect', '--format', '{{.State.Status}}', ...writers).split(/\r?\n/), ['exited', 'exited']);
  const active = pg(donor, 'postgres', metaDb,
    'SELECT count(*) FROM "PipelineRun" WHERE status IN (\'QUEUED\', \'RUNNING\', \'CANCEL_REQUESTED\')');
  assert.equal(active, '0');
  result.frozenAt = new Date().toISOString();
  result.activeRunsAtBackup = Number(active);
  result.postgresVersion = compose(donor, 'exec', '-T', 'postgres', 'pg_dump', '--version');
  databaseArchive(donor, 'postgres', metaDb, 'metadata.dump', false);
  databaseArchive(donor, 'pipeline-target', targetDb, 'analytics.dump', false);
  volumeTool(donor, true, 'test -d /artifacts/runs && test -z "$(find /artifacts/runs -type l)" && tar -czf /backup/parquet-volume.tar.gz -C /artifacts runs');
  const backup = archives.map(describeArchive);
  result.backup = backup;
  result.backupCompletedAt = new Date().toISOString();

  // Delete the donor fixture before starting any restore service.
  compose(donor, 'down', '--volumes', '--remove-orphans');
  assert.equal(docker('ps', '-a', '--filter', 'label=com.docker.compose.project=' + donor, '--quiet'), '');
  assert.equal(docker('volume', 'ls', '--filter', 'label=com.docker.compose.project=' + donor, '--quiet'), '');
  result.donorRemovedBeforeRestore = true;
  assert.deepEqual(archives.map(describeArchive), backup);
  const restoreTimer = performance.now();
  started.add(restored);
  compose(restored, 'up', '--detach', '--wait', '--wait-timeout', '120', '--pull', 'never', 'postgres', 'redis', 'pipeline-target');
  assert.equal(pg(restored, 'postgres', metaDb, "SELECT to_regclass('public.\"PipelinePublication\"') IS NULL"), 't');
  assert.equal(pg(restored, 'pipeline-target', targetDb, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'fixture_output'"), '0');
  // The fixture initializer creates only this empty schema and the writer role. RESTRICT guards the empty-schema invariant.
  pg(restored, 'pipeline-target', targetDb, 'DROP SCHEMA fixture_output RESTRICT');
  databaseArchive(restored, 'postgres', metaDb, 'metadata.dump', true);
  databaseArchive(restored, 'pipeline-target', targetDb, 'analytics.dump', true);
  compose(restored, 'up', '--no-start', '--no-deps', '--pull', 'never', 'pipeline-api', 'pipeline-worker');
  volumeTool(restored, false,
    'test -z "$(find /artifacts/runs -mindepth 1 2>/dev/null)" && tar -xzf /backup/parquet-volume.tar.gz -C /artifacts');
  result.restoredMigrationCount = Number(pg(restored, 'postgres', metaDb,
    'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL'));
  assert.ok(result.restoredMigrationCount > 0);
  compose(restored, 'run', '--rm', '--no-deps', '--pull', 'never', 'pipeline-migrate');
  compose(restored, 'up', '--detach', '--no-deps', '--wait', '--wait-timeout', '120', '--pull', 'never', 'pipeline-api', 'pipeline-worker');
  const verified = apiCheck(restored, 'verify');
  assert.equal(verified.mode, 'verify');
  assert.equal(verified.workerStatus, 'SUCCEEDED');
  assert.deepEqual(verified.recovered, seed.baseline);
  result.verified = verified;
  result.restoreWithVerificationMs = Math.round(performance.now() - restoreTimer);
  result.status = 'VERIFIED_LOCAL';
} catch (error) {
  result.error = error.message;
  process.exitCode = 1;
} finally {
  for (const project of started) {
    try {
      if (result.error) {
        try {
          compose(project, 'logs', '--no-color', '--tail', '35', 'pipeline-api', 'pipeline-worker', 'pipeline-target');
        } catch (error) {
          result.diagnosticsError = error.message;
        }
      }
      compose(project, 'down', '--volumes', '--remove-orphans');
      const filter = 'label=com.docker.compose.project=' + project;
      const remaining = [
        docker('ps', '-a', '--filter', filter, '--quiet'),
        docker('network', 'ls', '--filter', filter, '--quiet'),
        docker('volume', 'ls', '--filter', filter, '--quiet'),
      ].filter(Boolean);
      result.cleanup.push({ project, remaining });
      assert.deepEqual(remaining, []);
    } catch (error) {
      result.cleanup.push({ project, error: error.message });
      process.exitCode = 1;
    }
  }
  try {
    if (started.size) {
      assert.equal(docker('ps', '-a', '--filter', 'label=org.data-explorer.restore-helper=' + helpers, '--quiet'), '');
    }
    for (const name of archives) {
      try {
        unlinkSync(join(bundle, name));
        result.backupsRemoved.push(name);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    rmdirSync(bundle);
  } catch (error) {
    result.cleanupError = error.message;
    process.exitCode = 1;
  }
  result.elapsedMs = Math.round(performance.now() - startTimer);
  if (process.exitCode) result.status = 'FAILED';
  writeFileSync(join(reportDir, 'summary.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ status: result.status, error: result.error, verified: result.verified, cleanup: result.cleanup }));
}
