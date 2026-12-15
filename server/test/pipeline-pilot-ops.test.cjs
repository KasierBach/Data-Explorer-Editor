const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { evaluate, planRetention } = require('../workers/pipelines/pilot-ops.cjs');

const hour = 3600000;
const now = Date.parse('2026-12-15T12:00:00Z');
const files = ['metadata.dump', 'analytics.dump', 'parquet-volume.tar.gz', 'recovery-point.json'];

function point(id, ageHours, withProof = false) {
  const archives = files.map((name) => ({
    name, sha256: createHash('sha256').update(id + name).digest('hex'),
  }));
  return {
    id, capturedAt: new Date(now - ageHours * hour).toISOString(), archives,
    ...(withProof ? { restore: { verifiedAt: new Date(now).toISOString(), status: 'restored', archives } } : {}),
  };
}

test('keeps the newest complete and newest proven restore independently', () => {
  const plan = planRetention([point('older', 400), point('proven', 15, true), point('newest', 4), point('recent', 24)], now);
  const states = Object.fromEntries(plan.decisions.map(({ id, reason }) => [id, reason]));
  assert.deepEqual(states, {
    newest: 'latest-complete', proven: 'latest-verified-restore',
    recent: 'inside-retention', older: 'retention-expired',
  });
  assert.equal(plan.latestCompleteWithinRpo, true);
  assert.equal(plan.verifiedPointWithinRpo, true);
  assert.equal(plan.lastVerifiedAgeHours, 15);
});

test('uses an inclusive expiry boundary and keeps the last available restore even if it is old', () => {
  const plan = planRetention([point('proven', 360, true), point('latest', 10), point('boundary', 336), point('older', 500)], now);
  assert.deepEqual(plan.decisions.map(({ decision }) => decision), ['keep', 'hold', 'keep', 'eligible']);
  assert.equal(plan.verifiedPointWithinRpo, false);
  assert.equal(planRetention([point('latest', 3), point('proof', 4, true), point('boundary', 336)], now)
    .decisions.at(-1).decision, 'eligible');
});

test('holds expiry without a matching restore receipt and does not count partial or future input', () => {
  const changed = point('changed', 4, true);
  changed.restore.archives = structuredClone(changed.archives);
  changed.restore.archives[0].sha256 = 'a'.repeat(64);
  const incomplete = point('partial', 1);
  incomplete.archives.pop();
  const invalid = { ...point('invalid', 2), capturedAt: '2026-11-31T12:00:00Z' };
  const plan = planRetention([point('old', 400), invalid, incomplete, changed, point('future', -1), point('recent', 3)], now);
  assert.equal(plan.latestCompleteAgeHours, 3);
  assert.equal(plan.lastVerifiedAgeHours, null);
  assert.equal(plan.decisions.find(({ id }) => id === 'old').reason, 'no-verified-restore-point');
  for (const id of ['partial', 'future', 'invalid']) {
    assert.equal(plan.decisions.find((entry) => entry.id === id).reason, 'incomplete-manifest-or-invalid-time');
  }
  assert.throws(() => planRetention([point('duplicate', 5), point('duplicate', 10)], now));
});

function metrics(seconds, memory, disk) {
  return {
    queue: { count: seconds ? 1 : 0, oldestSeconds: seconds },
    apiMemory: { used: memory, limit: 100 }, workerMemory: { used: memory, limit: 100 },
    disk: { used: disk, limit: 100 },
  };
}

test('classifies alert thresholds at the exact inclusive boundary and clears at normal readings', () => {
  assert.equal(evaluate(metrics(59.99, 79, 79)).severity, 'ok');
  assert.deepEqual(evaluate(metrics(60, 80, 80)).alerts.map(({ severity }) => severity), ['warning', 'warning', 'warning', 'warning']);
  assert.deepEqual(evaluate(metrics(180, 90, 90)).alerts.map(({ severity }) => severity), ['critical', 'critical', 'critical', 'critical']);
  assert.equal(evaluate(metrics(0, 40, 79)).severity, 'ok');
});

test('rejects missing budgets and inconsistent queue metrics in place of a healthy alert', () => {
  const unlimited = metrics(0, 20, 50);
  unlimited.apiMemory.limit = 0;
  assert.throws(() => evaluate(unlimited), /finite budget/);
  const inconsistent = metrics(0, 20, 50);
  inconsistent.queue.count = 1;
  assert.throws(() => evaluate(inconsistent), /Queue count and age disagree/);
});
