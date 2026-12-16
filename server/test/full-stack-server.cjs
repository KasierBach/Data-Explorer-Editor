const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { createE2eEnvironment } = require('./e2e-environment.cjs');

// Run from a clean checkout so neither Nest nor generated Prisma loads workstation secrets.
assert.equal(existsSync(join(__dirname, '../.env')), false, 'Full-stack fixture requires a checkout without server/.env.');
const pipelineRoot = process.env.PIPELINE_WORKER_ROOT;
if (pipelineRoot) {
  assert.equal(dirname(resolve(pipelineRoot)), resolve(tmpdir()));
  assert.match(basename(pipelineRoot), /^data-explorer-pipeline-browser-[a-f0-9-]{36}$/);
}
process.env = {
  ...createE2eEnvironment(process.env),
  ...(pipelineRoot ? { PIPELINE_WORKER_ROOT: pipelineRoot } : {}),
  PORT: '3001',
};
process.chdir(join(__dirname, '..'));
require('../dist/src/main.js');
