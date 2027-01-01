const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');

const [apiImage, workerImage, output] = process.argv.slice(2);
assert.ok(apiImage && workerImage && output, 'Usage: run-pipeline-g3.cjs API_IMAGE WORKER_IMAGE NEW_OUTPUT_DIRECTORY');
assert.notEqual(apiImage, workerImage, 'Use distinct API and worker tags');
const root = realpathSync(resolve(__dirname, '../..'));
const outputRoot = join(root, 'output');
mkdirSync(outputRoot, { recursive: true });
assert.equal(realpathSync(outputRoot), outputRoot, 'Use the worktree output directory');
const dir = resolve(root, output);
const relativeOutput = relative(outputRoot, dir);
assert.ok(relativeOutput && !isAbsolute(relativeOutput) &&
  relativeOutput !== '..' && !relativeOutput.startsWith('..' + sep), 'Use a new directory below output');
assert.equal(realpathSync(dirname(dir)), dirname(dir), 'Use a resolved output parent');
mkdirSync(dir);
const env = { ...process.env, PIPELINE_API_IMAGE: apiImage, PIPELINE_WORKER_IMAGE: workerImage };
const report = { status: 'FAILED', expectedSha: env.GITHUB_SHA ?? null, images: {}, tests: {} };
const timer = performance.now();

function invoke(program, args) {
  const child = spawnSync(program, args, {
    cwd: root, env, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024,
  });
  const stdout = child.stdout ?? '';
  const stderr = child.stderr ?? '';
  appendFileSync(join(dir, 'commands.log'), [program + ' ' + args.join(' '), stdout, stderr].filter(Boolean).join('\n') + '\n');
  if (child.error) throw child.error;
  assert.equal(child.status, 0, (stderr || stdout).slice(-1200) || program + ' failed');
  return stdout.trim();
}

function runFaults(docker) {
  const project = 'data-explorer-ci-g3-faults-' + randomUUID().slice(0, 8);
  const filter = 'label=com.docker.compose.project=' + project;
  const compose = (...args) => docker('compose', '--project-name', project,
    '-f', 'server/test/compose.e2e.yml', '-f', 'server/test/compose.pipelines-postgres.e2e.yml',
    '-f', 'server/test/compose.pipelines-runtime.e2e.yml', '-f', 'server/test/compose.pipelines-t11.e2e.yml', ...args);
  const resources = () => [
    docker('ps', '-aq', '--filter', filter),
    docker('network', 'ls', '--quiet', '--filter', filter),
    docker('volume', 'ls', '--quiet', '--filter', filter),
  ].filter(Boolean);
  const fault = report.tests.faults = { project, scenarios: [], remaining: null };
  assert.deepEqual(resources(), []);
  compose('config', '--quiet');
  try {
    compose('up', '--detach', '--wait', '--wait-timeout', '120', '--pull', 'never', 'pipeline-api', 'pipeline-worker');
    for (const scenario of ['slow-source', 'disk-full']) {
      const result = compose('run', '--rm', '--no-deps', '--pull', 'never', 'pipeline-t11', scenario);
      const measured = JSON.parse(result.split(/\r?\n/).at(-1));
      assert.equal(measured.scenario, scenario);
      fault.scenarios.push(measured);
    }
  } catch (error) {
    fault.error = error.message;
    try {
      compose('logs', '--no-color', '--tail', '35', 'pipeline-api', 'pipeline-worker', 'pipeline-source');
    } catch (diagnosticError) {
      fault.diagnosticsError = diagnosticError.message;
    }
    throw error;
  } finally {
    compose('down', '--volumes', '--remove-orphans');
    fault.remaining = resources();
    assert.deepEqual(fault.remaining, []);
  }
}

try {
  report.head = invoke('git', ['rev-parse', 'HEAD']);
  if (report.expectedSha !== null) assert.equal(report.head, report.expectedSha, 'Runner SHA must match the checkout');
  const context = invoke('docker', ['context', 'show']);
  const socket = invoke('docker', ['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}']);
  assert.match(socket, /^(npipe|unix):\/\//, 'Use a local Docker engine');
  const docker = (...args) => invoke('docker', ['--context', context, ...args]);
  for (const tag of [apiImage, workerImage]) {
    report.images[tag] = docker('image', 'inspect', tag, '--format', '{{.Id}}');
  }
  assert.notEqual(report.images[apiImage], report.images[workerImage], 'Use distinct API and worker images');

  report.stage = 'policy-unit';
  invoke(process.execPath, ['--test', 'server/test/pipeline-pilot-ops.test.cjs']);
  report.tests.policyUnit = 'passed';
  report.stage = 'faults';
  runFaults(docker);
  report.stage = 'restore';
  const restore = join(relativeOutput, 'restore');
  const restoreDir = join('output', restore);
  invoke(process.execPath, ['server/test/run-pipeline-restore.cjs', apiImage, workerImage, restoreDir]);
  const receipt = join(restoreDir, 'summary.json');
  const recovery = JSON.parse(readFileSync(join(root, receipt), 'utf8'));
  assert.equal(recovery.status, 'VERIFIED_LOCAL');
  assert.deepEqual(Object.fromEntries(recovery.images.map(({ tag, id }) => [tag, id])), report.images);
  report.tests.restore = { receipt, milliseconds: recovery.restoreWithVerificationMs };

  report.stage = 'monitoring';
  const policyDir = join('output', relativeOutput, 'monitoring');
  invoke(process.execPath, ['server/test/run-pipeline-pilot-ops.cjs', apiImage, workerImage, policyDir, receipt]);
  const monitoringReceipt = join(policyDir, 'summary.json');
  const policy = JSON.parse(readFileSync(join(root, monitoringReceipt), 'utf8'));
  assert.equal(policy.status, 'VERIFIED_LOCAL');
  assert.deepEqual(Object.fromEntries(policy.images.map(({ image, id }) => [image, id])), report.images);
  report.tests.monitoring = { receipt: monitoringReceipt, samples: policy.stages.length };
  report.stage = 'complete';
  report.status = 'VERIFIED_LOCAL';
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  report.elapsedMs = Math.round(performance.now() - timer);
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, stage: report.stage, elapsedMs: report.elapsedMs, error: report.error }));
}
