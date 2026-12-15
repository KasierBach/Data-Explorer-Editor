const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const policy = require('./pilot-policy.json');

const backupFiles = ['metadata.dump', 'analytics.dump', 'parquet-volume.tar.gz', 'recovery-point.json'];
const hourMs = 3600000;
const ageHours = (now, time) => Number(((now - time) / hourMs).toFixed(2));

function archiveHashes(archives) {
  if (!Array.isArray(archives) || archives.length !== backupFiles.length) return null;
  const byName = new Map(archives.map(({ name, sha256 }) => [name, sha256]));
  const hashes = backupFiles.map((name) => byName.get(name));
  return hashes.every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) ? hashes : null;
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  return new Date(time).toISOString() === canonical ? time : NaN;
}

function planRetention(points, now = Date.now()) {
  assert.ok(Array.isArray(points) && Number.isFinite(now), 'Expected a backup inventory and valid clock');
  const ids = new Set();
  const entries = points.map((point) => {
    assert.ok(typeof point.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(point.id) && !ids.has(point.id),
      'Backup point IDs must be unique and contain only letters, digits, hyphens and underscores');
    ids.add(point.id);
    const captured = timestamp(point.capturedAt);
    const hashes = archiveHashes(point.archives);
    const verifiedAt = timestamp(point.restore?.verifiedAt);
    const verifiedHashes = archiveHashes(point.restore?.archives);
    const complete = Boolean(hashes && captured <= now);
    const verified = complete && verifiedAt >= captured && verifiedAt <= now &&
      point.restore.status === 'restored' && hashes.every((hash, index) => hash === verifiedHashes?.[index]);
    return { id: point.id, captured: complete ? captured : -Infinity, complete, verified };
  }).sort((a, b) => b.captured - a.captured || a.id.localeCompare(b.id));
  const latest = entries.find((point) => point.complete);
  const verified = entries.find((point) => point.verified);
  const cutoff = now - policy.backup.retainDays * 24 * hourMs;
  const decisions = entries.map((point) => {
    if (!point.complete) return { id: point.id, decision: 'hold', reason: 'incomplete-manifest-or-invalid-time' };
    if (point === latest) return { id: point.id, decision: 'keep', reason: 'latest-complete' };
    if (point === verified) return { id: point.id, decision: 'keep', reason: 'latest-verified-restore' };
    if (point.captured > cutoff) return { id: point.id, decision: 'keep', reason: 'inside-retention' };
    if (!verified) return { id: point.id, decision: 'hold', reason: 'no-verified-restore-point' };
    if (now - verified.captured > policy.backup.rpoHours * hourMs && point.captured >= verified.captured) {
      return { id: point.id, decision: 'hold', reason: 'newer-than-stale-verified-restore' };
    }
    return { id: point.id, decision: 'eligible', reason: 'retention-expired' };
  });
  return {
    cutoff: new Date(cutoff).toISOString(),
    latestCompleteAgeHours: latest ? ageHours(now, latest.captured) : null,
    lastVerifiedAgeHours: verified ? ageHours(now, verified.captured) : null,
    latestCompleteWithinRpo: Boolean(latest && now - latest.captured <= policy.backup.rpoHours * hourMs),
    verifiedPointWithinRpo: Boolean(verified && now - verified.captured <= policy.backup.rpoHours * hourMs),
    decisions,
  };
}

function evaluate(snapshot) {
  function alert(id, value, limits, unit) {
    assert.ok(Number.isFinite(value) && value >= 0, 'Missing or invalid measurement: ' + id);
    const severity = value >= limits.critical ? 'critical' : value >= limits.warning ? 'warning' : 'ok';
    return { id, value: Number(value.toFixed(2)), unit, severity };
  }
  function usedPercent({ used, limit }) {
    assert.ok(Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(limit) && limit > 0,
      'A valid measured usage and a finite budget are required');
    return 100 * used / limit;
  }
  assert.ok(Number.isSafeInteger(snapshot.queue.count) && snapshot.queue.count >= 0);
  assert.equal(snapshot.queue.oldestSeconds === 0, snapshot.queue.count === 0, 'Queue count and age disagree');
  const alerts = [
    alert('queue-age', snapshot.queue.oldestSeconds, policy.alert.queueAgeSeconds, 'seconds'),
    alert('api-memory', usedPercent(snapshot.apiMemory), policy.alert.memoryPercent, 'percent'),
    alert('worker-memory', usedPercent(snapshot.workerMemory), policy.alert.memoryPercent, 'percent'),
    alert('artifact-disk', usedPercent(snapshot.disk), policy.alert.artifactDiskPercent, 'percent'),
  ];
  const severity = alerts.some((item) => item.severity === 'critical') ? 'critical'
    : alerts.some((item) => item.severity === 'warning') ? 'warning' : 'ok';
  return { severity, alerts, snapshot };
}

function monitorCompose(project) {
  assert.match(project, /^[a-z0-9][a-z0-9_-]*$/, 'Use an exact Compose project name');
  const call = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim();
  const context = call('context', 'show');
  assert.match(call('context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}'), /^(npipe|unix):\/\//);
  const docker = (...args) => call('--context', context, ...args);
  const container = (name) => {
    const id = docker('ps', '--filter', 'label=com.docker.compose.project=' + project,
      '--filter', 'label=com.docker.compose.service=' + name, '--quiet');
    assert.match(id, /^[a-f0-9]{12,64}$/, 'Expected one running ' + name + ' container');
    return id;
  };
  const postgres = container('postgres');
  const api = container('pipeline-api');
  const worker = container('pipeline-worker');
  const sql = [
    'BEGIN READ ONLY;',
    'SELECT count(*), CASE WHEN count(*) = 0 THEN 0',
    'ELSE greatest(0.001, extract(epoch FROM clock_timestamp() - min("createdAt"))) END',
    "FROM \"PipelineRun\" WHERE status = 'QUEUED';",
    'COMMIT;',
  ].join(' ');
  const queueLine = docker('exec', postgres, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'e2e', '-d', 'data_explorer_e2e', '-c', sql);
  assert.match(queueLine, /^\d+\|\d+(?:\.\d+)?$/);
  const [count, oldestSeconds] = queueLine.split('|').map(Number);
  const memory = (id) => {
    const sample = docker('exec', id, 'cat', '/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory.max');
    assert.match(sample, /^\d+\s+\d+$/, 'Monitor requires a finite cgroup v2 memory limit');
    const [used, limit] = sample.split(/\s+/).map(Number);
    return { used, limit };
  };
  const disk = JSON.parse(docker('exec', worker, 'node', '-e', [
    "const fs = require('node:fs').statfsSync('/var/lib/data-explorer/pipelines');",
    'console.log(JSON.stringify({ used: fs.bsize * (fs.blocks - fs.bavail), limit: fs.bsize * fs.blocks }));',
  ].join(' ')));
  return evaluate({ queue: { count, oldestSeconds }, apiMemory: memory(api), workerMemory: memory(worker), disk });
}

if (require.main === module) {
  try {
    const [command, input, asOf] = process.argv.slice(2);
    assert.ok(input, 'Usage: pilot-ops.cjs monitor-compose PROJECT or retention INVENTORY.json [UTC_TIMESTAMP]');
    if (command === 'monitor-compose' && asOf === undefined) {
      const result = monitorCompose(input);
      console.log(JSON.stringify(result));
      process.exitCode = { ok: 0, warning: 2, critical: 3 }[result.severity];
    } else if (command === 'retention') {
      const { points } = JSON.parse(readFileSync(input, 'utf8'));
      console.log(JSON.stringify(planRetention(points, asOf === undefined ? Date.now() : timestamp(asOf))));
    } else {
      throw new Error('Unknown pilot operations command');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { planRetention, evaluate, monitorCompose };
