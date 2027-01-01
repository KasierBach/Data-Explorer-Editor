import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Read contracts only: never import the Playwright configs, start a server, or
// execute the artifact CLI. Bounded Bash checks use builtins and stub functions
// with an empty PATH; no real npx/node, reports, or filesystem writes run there.
// Artifact/result rejection has its own unit suite.
const root = fileURLToPath(new URL('../../', import.meta.url));
const serverRequire = createRequire(resolve(root, 'server/package.json'));
const { load } = serverRequire('js-yaml');
const ts = serverRequire('typescript');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const workflow = load(read('.github/workflows/ci.yml'));
const jobs = workflow.jobs;
const browserJobIds = ['client-checks-build', 'client-browser', 'client'];
const helper = '../.github/scripts/browser-ci-artifacts.mjs';
const serverHelper = '../.github/scripts/server-ci-artifacts.mjs';
const serverBuildPath = '$RUNNER_TEMP/server-build';
const deploymentPolicy = '.github/scripts/deployment-policy.mjs';
const deploymentPath = '$RUNNER_TEMP/deployment-policy';
const deploymentWorkflows = [['.github/workflows/deploy-production.yml', 'backend', 'deploy-render.mjs'], ['.github/workflows/deploy-frontend.yml', 'frontend', 'vercel@59.6.2']];
const apiUrl = 'http://localhost:3001/api';
const buildPath = '$RUNNER_TEMP/browser-build';
const shardPath = '$RUNNER_TEMP/browser-shards';
const runIdentity = '${{github.sha}}-${{github.run_id}}-${{github.run_attempt}}';
const browserProjects = Object.freeze(['chromium', 'firefox', 'mobile-chrome', 'mobile-webkit']);
// Independent oracle for all 16 native selectors, not an alternate workflow mapping.
const cyclicNativeShards = [[1, 2, 3, 4], [2, 3, 4, 1], [3, 4, 1, 2], [4, 1, 2, 3]];
const asArray = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];
const sorted = (value) => [...asArray(value)].sort();
const expressions = (value) => String(value ?? '').trim().replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, body) => `\${{${body.replace(/\s+/g, '')}}}`);
const condition = (value) => expressions(value).replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').replace(/\s+/g, '');
const runtimePath = (value) => expressions(value).replaceAll('${{runner.temp}}', '$RUNNER_TEMP').replaceAll('${RUNNER_TEMP}', '$RUNNER_TEMP').replace(/\/$/, '');

function one(values, description) {
  assert.equal(values.length, 1, `Expected exactly one ${description}, found ${values.length}`);
  return values[0];
}

function words(line) {
  return (expressions(line).match(/(?:[^\s'\"]+|'[^']*'|\"[^\"]*\")+/g) ?? [])
    .map((word) => word.replace(/'([^']*)'|\"([^\"]*)\"/g, (_, single, double) => single ?? double));
}

function sequenceAt(actual, expected) {
  return actual.findIndex((_, index) => expected.every((word, offset) => actual[index + offset] === word));
}

function commands(job) {
  return job.steps.flatMap((step, index) => (step.run ?? '').split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    // A deploy command can be captured in an assignment's $(...) expression.
    // Inspect that command as well, without executing any shell code.
    .flatMap((line) => [line, ...line.matchAll(/\$\(([^()]*)\)/g)].map((part) => typeof part === 'string' ? part : part[1]))
    .map((line) => ({ step, index, line, words: words(line) })));
}

const matchingCommands = (job, ...sequence) => commands(job).filter((command) => sequenceAt(command.words, sequence) >= 0);
const command = (job, ...sequence) => one(matchingCommands(job, ...sequence), sequence.join(' '));
const actions = (job, name) => job.steps.filter((step) => step.uses?.split('@')[0] === name);
const action = (job, name) => one(actions(job, name), name);
const artifact = (job, name) => one(actions(job, 'actions/upload-artifact').filter((step) => expressions(step.with?.name).startsWith(`${name}-`)), `${name} upload`);
const workingDirectory = (job, step) => step['working-directory'] ?? job.defaults?.run?.['working-directory'];

function requiredStep(step) {
  assert.ok(step['continue-on-error'] === undefined || step['continue-on-error'] === false, 'Required steps must preserve failures');
  assert.ok(step.if === undefined || condition(step.if) === 'success()', 'Required producer steps must not have conditional skips');
}

function playwrightOptions(entry) {
  const at = sequenceAt(entry.words, ['playwright', 'test']);
  assert.ok(at >= 0);
  const args = entry.words.slice(at + 2);
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    assert.ok(word.startsWith('--'), `Browser inventory must not be narrowed by positional arguments: ${word}`);
    const equal = word.indexOf('=');
    const key = equal < 0 ? word.slice(2) : word.slice(2, equal);
    assert.ok(!Object.hasOwn(options, key), `Duplicate Playwright option: ${key}`);
    options[key] = equal >= 0 ? word.slice(equal + 1) : key === 'list' ? true : args[++index];
  }
  return options;
}

function nodes(source, predicate) {
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function parseSource(path) {
  const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  assert.equal(source.parseDiagnostics.length, 0, `${path} must parse without executing it`);
  return source;
}

function member(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return `${member(node.expression)}.${node.name.text}`;
  return undefined;
}

function property(object, name) {
  assert.ok(ts.isObjectLiteralExpression(object), 'Expected a literal configuration object');
  return one(object.properties.filter((entry) => ts.isPropertyAssignment(entry) && entry.name.text === name), `${name} configuration property`).initializer;
}

function literal(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map((entry) => {
    assert.ok(ts.isPropertyAssignment(entry), 'Configuration values must be statically inspectable');
    return [entry.name.text, literal(entry.initializer)];
  }));
  assert.fail(`Expected a literal, found ${ts.SyntaxKind[node.kind]}`);
}

function config(path) {
  const source = parseSource(path);
  const exported = one(source.statements.filter(ts.isExportAssignment), `${path} default export`);
  assert.ok(ts.isCallExpression(exported.expression));
  assert.equal(member(exported.expression.expression), 'defineConfig');
  return { source, exported, call: exported.expression, object: exported.expression.arguments.at(-1) };
}

function shellLines(step) {
  return step.run.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
}

function fixedLoop(step, variable, values) {
  const lines = shellLines(step);
  const start = one(lines.map((line, index) => ({ index, words: words(line).map((word) => word.replace(/;$/, '')) }))
    .filter((entry) => sequenceAt(entry.words, ['for', variable, 'in']) === 0), `${variable} loop`).index;
  assert.deepEqual(words(lines[start]).map((word) => word.replace(/;$/, '')), ['for', variable, 'in', ...values, 'do'], 'Loop values must be fixed and complete');
  let depth = 0;
  for (let index = start; index < lines.length; index++) {
    const tokens = words(lines[index]);
    if (tokens[0] === 'for') depth++;
    if (tokens[0] === 'done' && --depth === 0) return { lines, start, end: index };
  }
  assert.fail(`Unterminated ${variable} loop`);
}

function mappingAssignment(step, outer) {
  const lines = shellLines(step);
  const assignment = one(lines.map((line, index) => ({ line, index })).filter((entry) => entry.line.startsWith('native_shard=')), 'native shard assignment');
  let expression = assignment.line.slice('native_shard='.length);
  if (expression.startsWith('"') && expression.endsWith('"')) expression = expression.slice(1, -1);
  assert.ok(expression.startsWith('$(') && expression.endsWith(')'), 'Use only the common mapping CLI, not independent YAML arithmetic');
  assert.deepEqual(words(expression.slice(2, -1)), ['node', helper, 'shard-index', outer, '$project']);
  return assignment.index;
}

function browserInvocation(job) {
  const entry = command(job, 'playwright', 'test');
  return { ...entry, words: words(entry.line.replace(/;\s*then\s*$/, '')) };
}

function stubRecipe(step, outer = 1, failedProject = '', recordFailure = '') {
  const script = expressions(step.run).replaceAll('${{matrix.shardIndex}}', String(outer));
  assert.ok(!script.includes('${{'), 'Runtime check requires a fully resolved matrix recipe');
  const cases = cyclicNativeShards.flatMap((row, index) => row.map((native, ordinal) => `${index + 1}/${browserProjects[ordinal]}) native=${native} ;;`)).join('\n');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', `
    set -euo pipefail
    export PATH=
    readonly RUNNER_TEMP=/browser-ci-workflow-no-files
    readonly failed_project="$2" record_failure="$3"
    mkdir() { [[ "$#" == 1 && "$1" == "$RUNNER_TEMP/browser-build" ]]; }
    npx() {
      [[ "$#" -ge 3 && "$1" == --no-install && "$2" == playwright && "$3" == test ]] || return 97
      local arg previous='' selected=''
      for arg in "$@"; do
        if [[ "$previous" == --project ]]; then selected="$arg"; fi
        case "$arg" in --project=*) selected="\${arg#*=}" ;; esac
        previous="$arg"
      done
      printf 'test\\t%s\\t%s' "\${PLAYWRIGHT_JSON_OUTPUT_FILE-}" "\${PLAYWRIGHT_BLOB_OUTPUT_FILE-}"
      printf '\\t%s' "$@"
      printf '\\n'
      if [[ -n "$failed_project" && "$selected" == "$failed_project" ]]; then return 7; fi
    }
    node() {
      [[ "$1" == '${helper}' ]] || return 97
      case "$2" in
        shard-index)
          [[ "$#" == 4 ]] || return 97
          local native
          case "$3/$4" in
            ${cases}
            *) return 97 ;;
          esac
          printf 'map\\t%s\\t%s\\t%s\\n' "$3" "$4" "$native" >&2
          printf '%s\\n' "$native"
          ;;
        seal-build)
          [[ "$#" == 3 && "$3" == "$RUNNER_TEMP/browser-build" ]] || return 97
          printf 'seal\\t%s\\n' "$3"
          ;;
        record-shard)
          [[ "$#" == 6 ]] || return 97
          printf 'record\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "\${BROWSER_TEST_OUTCOME-}" "\${BROWSER_TEST_EXIT_CODE-}" "$3" "$4" "$5" "$6"
          if [[ -n "$record_failure" && "$6" == "$record_failure" ]]; then return 9; fi
          ;;
        *) return 97 ;;
      esac
    }
    eval "$1"
  `, 'browser-ci-workflow', script, failedProject, recordFailure], {
    cwd: root, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, 'The bounded stub-only recipe must terminate');
  return { status: result.status, events: result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split('\t')), mappings: result.stderr.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split('\t')) };
}

const base = config('client/playwright.config.ts');
const ci = config('client/playwright.ci.config.ts');
const merge = config('client/playwright.merge.config.ts');
const fullStack = config('client/playwright.full-stack.config.ts');
const clientPackage = JSON.parse(read('client/package.json'));

function device(project) {
  const use = property(project, 'use');
  const spread = one(use.properties.filter(ts.isSpreadAssignment), 'device preset');
  assert.ok(ts.isElementAccessExpression(spread.expression));
  assert.equal(member(spread.expression.expression), 'devices');
  return literal(spread.expression.argumentExpression);
}

function stringValues(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringValues) : [];
}

test('all same-run build producers and consumers use one exact Node patch', () => {
  const ids = [...browserJobIds, 'server', 'full-stack', 'containers'];
  for (const id of ids) {
    const node = action(jobs[id], 'actions/setup-node').with;
    assert.equal(node['node-version'], '22.23.5', `${id} must not resolve a floating runner cache version`);
    assert.equal(node['node-version-file'], undefined, `${id} must use the shared explicit patch`);
  }
  assert.equal(Object.values(jobs).flatMap(job => actions(job, 'actions/setup-node')).length, ids.length);
});

test('Docker watch parser checks are required before build sealing without running Docker', () => {
  const job = jobs['client-checks-build'];
  const entry = command(job, 'python', '-I', '-B', '../.github/scripts/docker-disk-watch.test.py');
  assert.deepEqual(entry.words, ['python', '-I', '-B', '../.github/scripts/docker-disk-watch.test.py']);
  requiredStep(entry.step);
  assert.equal(workingDirectory(job, entry.step), 'client');
  assert.ok(entry.index < command(job, 'node', helper, 'seal-build').index);
  assert.ok(stringValues(entry.step).every(value => !value.includes('secrets.')));
  for (const current of Object.values(jobs)) {
    assert.equal(matchingCommands(current, 'python', '-I', '-B', '../.github/scripts/docker-disk-watch.py').length, 0);
  }
});

test('CI remains an unfiltered main/PR workflow with read-only browser jobs and no new install or secret surface', () => {
  assert.equal(workflow.name, 'CI');
  assert.deepEqual(sorted(Object.keys(workflow.on)), ['pull_request', 'push']);
  for (const event of ['pull_request', 'push']) assert.deepEqual(workflow.on[event], { branches: ['main'] });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(sorted(Object.keys(jobs)), ['client', 'client-browser', 'client-checks-build', 'containers', 'full-stack', 'server']);
  assert.equal(workflow.concurrency['cancel-in-progress'], true);
  for (const id of browserJobIds) {
    const job = jobs[id];
    assert.equal(job['runs-on'], 'ubuntu-latest');
    assert.ok(Number.isInteger(job['timeout-minutes']) && job['timeout-minutes'] > 0);
    assert.equal(job.services, undefined);
    assert.equal(job.environment, undefined);
    assert.equal(job.container, undefined);
    assert.ok(job.permissions === undefined || JSON.stringify(job.permissions) === JSON.stringify(workflow.permissions));
    assert.ok(job['continue-on-error'] === undefined || job['continue-on-error'] === false);
    assert.equal(action(job, 'actions/checkout').with['persist-credentials'], false);
    const node = action(job, 'actions/setup-node').with;
    assert.equal(String(node['node-version']), '22.23.5');
    assert.equal(node.cache, 'npm');
    assert.equal(node['cache-dependency-path'], 'client/package-lock.json');
    for (const step of job.steps) {
      assert.ok(step['continue-on-error'] === undefined || step['continue-on-error'] === false);
      if (step.uses) assert.ok(['actions/checkout', 'actions/setup-node', 'actions/upload-artifact', 'actions/download-artifact'].includes(step.uses.split('@')[0]));
      if (step.run) assert.equal(workingDirectory(job, step), 'client');
    }
    for (const entry of commands(job)) {
      assert.equal(sequenceAt(entry.words, ['npm', 'install']), -1);
      assert.equal(sequenceAt(entry.words, ['npm', 'add']), -1);
      assert.equal(sequenceAt(entry.words, ['yarn', 'add']), -1);
      assert.equal(sequenceAt(entry.words, ['pnpm', 'add']), -1);
    }
    assert.ok(stringValues(job).every((value) => !value.includes('secrets.')), 'Browser jobs must not acquire secrets');
  }
  assert.ok(stringValues(workflow.env).every((value) => !value.includes('secrets.')));
});

test('Client checks retain lint, full coverage, prerender and exactly one explicitly bound build before sealing', () => {
  const job = jobs['client-checks-build'];
  assert.equal(job.needs, undefined);
  assert.equal(job.strategy, undefined);
  const checks = ['lint', 'test:cov', 'test:prerender', 'build'].map((script) => {
    const entry = command(job, 'npm', 'run', script);
    assert.deepEqual(entry.words, ['npm', 'run', script], `${script} must remain complete and unfiltered`);
    requiredStep(entry.step);
    return entry;
  });
  assert.ok(checks.every((entry, index) => index === 0 || checks[index - 1].index < entry.index));
  assert.equal(checks.at(-1).step.env.VITE_API_URL, apiUrl);
  assert.equal(command(job, 'node', '../.github/scripts/npm-audit.mjs').words.length, 2);
  assert.deepEqual(command(job, 'npm', 'ci').words, ['npm', 'ci']);
  const seal = command(job, 'node', helper, 'seal-build');
  requiredStep(seal.step);
  assert.equal(seal.step.env.VITE_API_URL, apiUrl);
  assert.ok(checks.at(-1).index < seal.index);
  assert.ok(seal.index < job.steps.indexOf(artifact(job, 'browser-build')));
  const unit = artifact(job, 'client-unit-verification');
  assert.equal(condition(unit.if), 'always()');
  assert.equal(unit.with.path, 'client/coverage/');
  assert.equal(unit.with['if-no-files-found'], 'error');
  for (const id of ['client-browser', 'client']) {
    assert.equal(matchingCommands(jobs[id], 'npm', 'run', 'build').length, 0);
    assert.equal(matchingCommands(jobs[id], 'vite', 'build').length, 0);
  }
});

test('Four non-fail-fast outer jobs run every fixed browser project sequentially using the common cyclic mapping', () => {
  const job = jobs['client-browser'];
  assert.deepEqual(job.strategy, { 'fail-fast': false, 'max-parallel': 4, matrix: { shardIndex: [1, 2, 3, 4] } });
  assert.deepEqual(asArray(job.needs), ['client-checks-build']);
  assert.equal(job.if, undefined);
  const run = browserInvocation(job);
  requiredStep(run.step);
  assert.ok(run.step.id, 'The shared browser step must have a stable identity');
  const loop = fixedLoop(run.step, 'project', browserProjects);
  const mapped = mappingAssignment(run.step, '${{matrix.shardIndex}}');
  const invoked = loop.lines.indexOf(run.line.trim());
  assert.ok(loop.start < mapped && mapped < invoked && invoked < loop.end, 'Each project must map and run inside the sequential loop');
  const runner = sequenceAt(run.words, ['npx', '--no-install', 'playwright', 'test']);
  assert.ok(runner >= 0);
  assert.deepEqual(playwrightOptions(run), { config: 'playwright.ci.config.ts', project: '$project', shard: '$native_shard/4', workers: '1', output: 'test-results/$project' }, 'Use native project/shard selectors only, without grep, positional narrowing or retry changes');
  const install = command(job, 'playwright', 'install');
  assert.deepEqual(install.words, ['npx', '--no-install', 'playwright', 'install', '--with-deps', 'chromium', 'firefox', 'webkit']);
  assert.ok(install.index < run.index);
  assert.equal(literal(property(ci.object, 'workers')), 1);
  assert.equal(jobs.client.strategy, undefined);
});

test('All four project legs share one required twenty-minute deadline inside the unchanged twenty-five-minute job', () => {
  const job = jobs['client-browser'];
  const run = browserInvocation(job);
  assert.equal(job['timeout-minutes'], 25);
  assert.equal(run.step['timeout-minutes'], 20, 'The GitHub Actions deadline covers the whole project loop, not twenty minutes per project');
  assert.equal(run.step.shell, 'bash');
  requiredStep(run.step);
  const lines = shellLines(run.step);
  assert.deepEqual(words(lines[0]), ['set', '-euo', 'pipefail']);
  assert.equal(job.steps.filter((step) => matchingCommands({ steps: [step] }, 'playwright', 'test').length > 0).length, 1);
  assert.ok(lines.every((line) => !line.includes('||') && !line.includes('&') && !words(line).includes('timeout') && !['break', 'continue', 'trap', 'set +e'].some((word) => line.startsWith(word))), 'No failure swallowing, background jobs, early loop exits or per-leg deadline resets');
});

test('Each browser project has distinct JSON, blob and test-results outputs within the unchanged outer upload roots', () => {
  const job = jobs['client-browser'];
  const run = browserInvocation(job);
  const runner = sequenceAt(run.words, ['npx', '--no-install', 'playwright', 'test']);
  assert.deepEqual(run.words.slice(0, runner), ['if', 'PLAYWRIGHT_JSON_OUTPUT_FILE=ci-results/$project/results.json', 'PLAYWRIGHT_BLOB_OUTPUT_FILE=ci-results/$project/blob-report.zip'], 'Reporter overrides must be scoped to each actual runner invocation');
  assert.equal(playwrightOptions(run).output, 'test-results/$project');
  for (const env of [job.env, run.step.env]) {
    assert.equal(env?.PLAYWRIGHT_JSON_OUTPUT_FILE, undefined, 'A shared reporter file would overwrite previous projects');
    assert.equal(env?.PLAYWRIGHT_BLOB_OUTPUT_FILE, undefined, 'A shared blob file would overwrite previous projects');
  }
  const upload = artifact(job, 'browser-shard');
  assert.equal(condition(upload.if), 'always()');
  assert.deepEqual(sorted(upload.with.path.trim().split(/\s+/)), ['client/ci-results/', 'client/test-results/']);
  assert.equal(actions(job, 'actions/upload-artifact').length, 1, 'Keep four outer artifacts rather than creating sixteen matrix jobs or uploads');
});

test('CI inherits all four browser projects, Pipelines mobile coverage, and default safety settings', () => {
  assert.equal(ci.call.arguments.length, 1, 'Use one spread configuration so Playwright cannot concatenate the inherited build server');
  const inherited = one(ci.object.properties.filter(ts.isSpreadAssignment), 'base configuration spread');
  assert.equal(member(inherited.expression), 'baseConfig');
  const imported = one(ci.source.statements.filter((node) => ts.isImportDeclaration(node) && node.importClause?.name?.text === 'baseConfig'), 'base Playwright import');
  assert.equal(literal(imported.moduleSpecifier), './playwright.config');
  const overrideNames = ci.object.properties.filter(ts.isPropertyAssignment).map((entry) => entry.name.text);
  for (const name of ['projects', 'testDir', 'testMatch', 'testIgnore', 'grep', 'grepInvert', 'retries', 'forbidOnly', 'fullyParallel', 'use']) assert.ok(!overrideNames.includes(name), `CI must inherit ${name}`);
  assert.equal(literal(property(base.object, 'testDir')), './e2e');
  assert.equal(literal(property(base.object, 'workers')), 1);
  assert.equal(literal(property(base.object, 'fullyParallel')), true);
  assert.equal(member(property(base.object, 'forbidOnly')), 'isCi');
  const retries = property(base.object, 'retries');
  assert.ok(ts.isConditionalExpression(retries));
  assert.equal(member(retries.condition), 'isCi');
  assert.equal(literal(retries.whenTrue), 2);
  assert.equal(literal(retries.whenFalse), 0);
  const isCi = one(nodes(base.source, (node) => ts.isVariableDeclaration(node) && node.name.text === 'isCi'), 'CI safety flag').initializer;
  assert.ok(ts.isCallExpression(isCi));
  assert.equal(member(isCi.expression), 'Boolean');
  assert.equal(member(isCi.arguments[0]), 'process.env.CI');
  const projects = property(base.object, 'projects').elements;
  const expected = [
    ['chromium', 'Desktop Chrome', 'testIgnore', '/mobile-workspace\\.spec\\.ts/'],
    ['firefox', 'Desktop Firefox', 'testIgnore', '/mobile-workspace\\.spec\\.ts/'],
    ['mobile-chrome', 'Pixel 7', 'testMatch', '/(?:mobile-workspace|public-pages|schema-keyboard-de10|pipelines-preview)\\.spec\\.ts/'],
    ['mobile-webkit', 'iPhone 13', 'testMatch', '/(?:mobile-workspace|public-pages|schema-keyboard-de10|pipelines-preview)\\.spec\\.ts/'],
  ];
  assert.equal(projects.length, expected.length);
  projects.forEach((project, index) => {
    const [name, preset, filter, pattern] = expected[index];
    assert.equal(literal(property(project, 'name')), name);
    assert.equal(device(project), preset);
    assert.equal(property(project, filter).text, pattern);
  });
  const checker = parseSource('client/scripts/typecheck-browser-tests.mjs');
  const sources = one(nodes(checker, (node) => ts.isCallExpression(node) && member(node.expression) === 'sources.push' && node.arguments.every(ts.isStringLiteralLike)), 'browser config typecheck registration');
  assert.deepEqual(sorted(sources.arguments.map(literal)), sorted(['playwright.config.ts', 'playwright.ci.config.ts', 'playwright.merge.config.ts', 'playwright.full-stack.config.ts']));
  const collected = nodes(checker, (node) => ts.isCallExpression(node) && member(node.expression) === 'collectTypeScript' && ts.isCallExpression(node.arguments[0]) && member(node.arguments[0].expression) === 'join');
  assert.deepEqual(sorted(collected.map((call) => literal(call.arguments[0].arguments[1]))), ['e2e', 'full-stack']);
});

test('The complete inventory and sixteen native project-leg inventories freeze before the same source-bound build is sealed', () => {
  const job = jobs['client-checks-build'];
  const inventories = matchingCommands(job, 'playwright', 'test');
  assert.equal(inventories.length, 2, 'Freeze one full list and a nested four-outer/four-project native list loop, not a magic test count');
  const options = inventories.map(playwrightOptions);
  for (const selection of options) {
    assert.equal(selection.list, true);
    assert.equal(selection.reporter, 'json');
    assert.ok(selection.workers === undefined || selection.workers === '1');
    assert.ok(selection.config === undefined || selection.config === 'playwright.ci.config.ts');
    assert.ok(Object.keys(selection).every((key) => ['list', 'reporter', 'workers', 'config', 'project', 'shard'].includes(key)), 'No grep, test-name, retry or other inventory narrowing');
  }
  assert.equal(options[0].project, undefined);
  assert.equal(options[0].shard, undefined);
  assert.equal(options[1].project, '$project');
  assert.equal(options[1].shard, '$native_shard/4');
  assert.equal(options[1].workers, '1');
  const seal = command(job, 'node', helper, 'seal-build');
  assert.ok(inventories.every((entry) => entry.index === seal.index));
  assert.deepEqual(seal.words, ['node', helper, 'seal-build', '$out']);
  const outer = fixedLoop(seal.step, 'shard', ['1', '2', '3', '4']);
  const project = fixedLoop(seal.step, 'project', browserProjects);
  const mapped = mappingAssignment(seal.step, '$shard');
  const full = outer.lines.indexOf(inventories[0].line.trim());
  const native = outer.lines.indexOf(inventories[1].line.trim());
  assert.ok(full < outer.start && outer.start < project.start && project.start < mapped && mapped < native && native < project.end && project.end < outer.end, 'Every outer/project inventory must use its mapped native selector inside both fixed loops');
  assert.ok(outer.end < outer.lines.indexOf(seal.line.trim()), 'Seal only after all sixteen leg inventories exist');
  assert.ok(outer.lines.some((line) => words(line).includes(`out=${buildPath}`)));
  for (const entry of inventories) assert.ok(sequenceAt(entry.words, ['npx', '--no-install', 'playwright', 'test']) > 0);
  assert.deepEqual(inventories[0].words.slice(0, sequenceAt(inventories[0].words, ['npx'])), ['PLAYWRIGHT_JSON_OUTPUT_FILE=$out/inventory.json']);
  assert.deepEqual(inventories[1].words.slice(0, sequenceAt(inventories[1].words, ['npx'])), ['PLAYWRIGHT_JSON_OUTPUT_FILE=$out/inventory-${shard}-${project}.json'], 'Use outer/project identity in the sealed filenames, not only the native index');
  assert.equal(seal.step.shell, 'bash');
  assert.deepEqual(words(outer.lines[0]), ['set', '-euo', 'pipefail']);
  requiredStep(seal.step);
});

test('Stub-only inventory execution enumerates all sixteen native selectors and distinct frozen files before sealing', () => {
  const seal = command(jobs['client-checks-build'], 'node', helper, 'seal-build');
  const actual = stubRecipe(seal.step);
  assert.equal(actual.status, 0);
  const expected = [{ outer: null, project: null, native: null }, ...cyclicNativeShards.flatMap((row, index) => row.map((native, ordinal) => ({ outer: index + 1, project: browserProjects[ordinal], native })))];
  const listed = actual.events.filter((event) => event[0] === 'test');
  assert.equal(listed.length, 17, 'One full source inventory plus sixteen nonempty native project lists');
  expected.forEach((leg, index) => {
    const [kind, json, blob, ...argv] = listed[index];
    assert.equal(kind, 'test');
    assert.equal(json, `/browser-ci-workflow-no-files/browser-build/inventory${leg.outer === null ? '' : `-${leg.outer}-${leg.project}`}.json`);
    assert.equal(blob, '');
    assert.deepEqual(argv.slice(0, 3), ['--no-install', 'playwright', 'test']);
    const selection = playwrightOptions({ words: argv });
    assert.equal(selection.list, true);
    assert.equal(selection.reporter, 'json');
    assert.equal(selection.project, leg.project ?? undefined);
    assert.equal(selection.shard, leg.native === null ? undefined : `${leg.native}/4`);
    if (leg.outer !== null) assert.equal(selection.workers, '1');
  });
  assert.equal(new Set(listed.map((event) => event[1])).size, 17);
  assert.deepEqual(actual.mappings, expected.slice(1).map((leg) => ['map', String(leg.outer), leg.project, String(leg.native)]));
  assert.deepEqual(actual.events.at(-1), ['seal', '/browser-ci-workflow-no-files/browser-build']);
  assert.equal(actual.events.length, 18, 'No alternate CLI or extra test pass may replace the frozen inventory');
});

test('Preview verifies the installed sealed source binding and never rebuilds or changes the mock API variant', () => {
  const originalServer = literal(property(base.object, 'webServer'));
  const previewServer = literal(property(ci.object, 'webServer'));
  assert.deepEqual(previewServer.env, originalServer.env);
  assert.deepEqual(previewServer.env, { VITE_API_URL: apiUrl });
  assert.deepEqual(words(previewServer.command), ['npm', 'run', 'preview', '--', '--host', '127.0.0.1', '--port', '4173']);
  for (const name of ['url', 'reuseExistingServer', 'timeout']) assert.deepEqual(previewServer[name], originalServer[name]);
  assert.equal(clientPackage.scripts.preview, 'vite preview');
  assert.equal(literal(property(base.object, 'use')).baseURL, previewServer.url);
  const binding = property(ci.object, 'metadata');
  assert.ok(ts.isIdentifier(binding));
  const context = one(nodes(ci.source, (node) => ts.isVariableDeclaration(node) && node.name.text === binding.text), 'source binding declaration');
  assert.ok(ts.isAwaitExpression(context.initializer));
  assert.equal(member(context.initializer.expression.expression), 'readBrowserBinding');
  const verify = one(nodes(ci.source, (node) => ts.isCallExpression(node) && member(node.expression) === 'verifyBuild'), 'installed build verification');
  assert.equal(member(verify.arguments[1]), binding.text);
  assert.equal(literal(verify.arguments[2]), true);
  assert.ok(verify.end < ci.exported.pos, 'The source binding must be checked before configuring the browser runner');
  const requested = one(nodes(ci.source, (node) => ts.isVariableDeclaration(node) && node.name.text === member(verify.arguments[0])), 'artifact environment binding');
  assert.equal(member(requested.initializer), 'process.env.BROWSER_BUILD_ARTIFACT');
  assert.ok(nodes(ci.source, (node) => ts.isThrowStatement(node)).some((node) => ts.isNewExpression(node.expression) && node.expression.arguments?.some((argument) => ts.isStringLiteral(argument) && argument.text === 'BROWSER_BUILD_ARTIFACT_REQUIRED')));
  const job = jobs['client-browser'];
  const install = command(job, 'node', helper, 'install-build');
  assert.deepEqual(install.words, ['node', helper, 'install-build', buildPath]);
  requiredStep(install.step);
  const run = command(job, 'playwright', 'test');
  assert.ok(install.index < run.index);
  assert.equal(runtimePath(run.step.env.BROWSER_BUILD_ARTIFACT), buildPath);
  for (const id of browserJobIds) {
    for (const env of [jobs[id].env, ...jobs[id].steps.map((step) => step.env)]) {
      if (env && Object.hasOwn(env, 'VITE_API_URL')) assert.equal(env.VITE_API_URL, apiUrl);
    }
  }
});

test('Build and report artifacts are SHA/run/attempt scoped and downloads cannot silently select or flatten other runs', () => {
  const built = artifact(jobs['client-checks-build'], 'browser-build');
  const shard = artifact(jobs['client-browser'], 'browser-shard');
  assert.equal(expressions(built.with.name), `browser-build-${runIdentity}`);
  assert.equal(expressions(shard.with.name), `browser-shard-${runIdentity}-\${{matrix.shardIndex}}`);
  assert.equal(runtimePath(built.with.path), buildPath);
  assert.equal(built.with['include-hidden-files'], true);
  for (const id of browserJobIds) {
    for (const upload of actions(jobs[id], 'actions/upload-artifact')) {
      assert.ok(expressions(upload.with.name).includes(runIdentity), 'Every browser artifact must bind source, run and attempt');
      assert.equal(upload.with['if-no-files-found'], 'error');
      assert.ok(Number.isInteger(upload.with['retention-days']) && upload.with['retention-days'] > 0);
    }
  }
  for (const id of ['client-browser', 'client']) {
    const download = one(actions(jobs[id], 'actions/download-artifact').filter((step) => step.with.name), `${id} exact build download`);
    assert.equal(expressions(download.with.name), expressions(built.with.name));
    assert.equal(runtimePath(download.with.path), buildPath);
    assert.deepEqual(sorted(Object.keys(download.with)), ['name', 'path']);
    requiredStep(download);
  }
  const reports = one(actions(jobs.client, 'actions/download-artifact').filter((step) => step.with.pattern), 'same-run shard download');
  assert.equal(expressions(reports.with.pattern), `browser-shard-${runIdentity}-*`);
  assert.equal(runtimePath(reports.with.path), shardPath);
  assert.ok(reports.with['merge-multiple'] === undefined || reports.with['merge-multiple'] === false, 'Preserve each shard artifact directory');
  assert.ok(Object.keys(reports.with).every((key) => ['pattern', 'path', 'merge-multiple'].includes(key)), 'No cross-repository, token, run-id or artifact-id fallback');
});

test('Each project leg records its actual exit and outcome inside the shared step before diagnostics-only merge', () => {
  const reporters = literal(property(ci.object, 'reporter'));
  assert.deepEqual(reporters, [['github'], ['json', { outputFile: 'ci-results/results.json' }], ['blob', { outputFile: 'ci-results/blob-report.zip' }]]);
  const job = jobs['client-browser'];
  const run = browserInvocation(job);
  const record = command(job, 'node', helper, 'record-shard');
  assert.equal(record.index, run.index, 'Every project must record in-loop; a post-test step cannot recover individual exits');
  assert.equal(record.step, run.step);
  requiredStep(record.step);
  assert.equal(record.step.env.BROWSER_TEST_OUTCOME, undefined, 'Record each invocation, not the eventual aggregate step outcome');
  assert.equal(record.step.env.BROWSER_TEST_EXIT_CODE, undefined);
  const recordWords = words(record.line.replace(/;\s*then\s*$/, ''));
  assert.deepEqual(recordWords, ['if', '!', 'BROWSER_TEST_OUTCOME=$test_outcome', 'BROWSER_TEST_EXIT_CODE=$test_exit', 'node', helper, 'record-shard', 'ci-results/$project', buildPath, '${{matrix.shardIndex}}', '$project']);
  const loop = fixedLoop(run.step, 'project', browserProjects);
  const invoked = loop.lines.indexOf(run.line.trim());
  const recorded = loop.lines.indexOf(record.line.trim());
  assert.ok(invoked > loop.start && recorded > invoked && recorded < loop.end);
  assert.deepEqual(loop.lines.slice(invoked + 1, recorded), ['test_exit=0', 'test_outcome=success', 'else', 'test_exit=$?', 'test_outcome=failure', 'failed=1', 'fi'], 'Capture the actual nonzero npx status before any later command can overwrite $?');
  assert.deepEqual(loop.lines.slice(recorded + 1, loop.end), ['failed=1', 'fi'], 'A record error must fail the outer job without stopping later projects');
  assert.deepEqual(loop.lines.slice(0, loop.start), ['set -euo pipefail', 'failed=0']);
  assert.deepEqual(loop.lines.slice(loop.end + 1), ['exit "$failed"'], 'A later successful project cannot clear an earlier failure');
  const upload = artifact(job, 'browser-shard');
  assert.equal(condition(upload.if), 'always()');
  assert.deepEqual(sorted(upload.with.path.trim().split(/\s+/)), ['client/ci-results/', 'client/test-results/']);
  assert.ok(record.index < job.steps.indexOf(upload));
  const artifactSource = parseSource('.github/scripts/browser-ci-artifacts.mjs');
  const retainedPath = one(nodes(artifactSource, (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'shardDirectory'), 'retained shard directory');
  const joined = one(nodes(retainedPath, (node) => ts.isCallExpression(node) && member(node.expression) === 'join'), 'retained artifact path');
  assert.equal(joined.arguments[1].getText(artifactSource), '`browser-shard-${context.releaseSha}-${context.runId}-${context.runAttempt}-${shard}`');
  assert.equal(literal(joined.arguments[2]), 'ci-results');
  assert.equal(member(joined.arguments[3]), 'project', 'Consumers must retain each project subdirectory under the outer artifact common ancestor');
  assert.equal(merge.call.arguments.length, 1);
  assert.deepEqual(merge.object.properties.map((entry) => entry.name.text), ['reporter']);
  assert.deepEqual(literal(property(merge.object, 'reporter')), [['html', { outputFolder: 'playwright-report', open: 'never' }], ['json', { outputFile: 'ci-results/merged-results.json' }]]);
  const prepare = command(jobs.client, 'node', helper, 'prepare-reports');
  assert.deepEqual(prepare.words, ['node', helper, 'prepare-reports', shardPath]);
  const merged = command(jobs.client, 'playwright', 'merge-reports');
  assert.deepEqual(merged.words, ['npx', '--no-install', 'playwright', 'merge-reports', '--config=playwright.merge.config.ts', 'all-blob-reports']);
  assert.ok(prepare.index < merged.index);
  assert.equal(matchingCommands(jobs.client, 'playwright', 'test').length, 0, 'The stable gate must not replace missing reports with a rerun');
});

test('Stub-only browser execution covers every cyclic native selector with separated evidence and coherent successful exits', () => {
  const run = browserInvocation(jobs['client-browser']);
  const selectors = [];
  for (let outer = 1; outer <= 4; outer++) {
    const actual = stubRecipe(run.step, outer);
    assert.equal(actual.status, 0, `Outer job ${outer} must succeed only when all four test and record invocations succeed`);
    assert.equal(actual.events.length, 8, 'Four sequential runner/record pairs, no parallel background work');
    assert.deepEqual(actual.mappings, browserProjects.map((project, index) => ['map', String(outer), project, String(cyclicNativeShards[outer - 1][index])]));
    browserProjects.forEach((project, index) => {
      const native = cyclicNativeShards[outer - 1][index];
      const [kind, json, blob, ...argv] = actual.events[index * 2];
      assert.equal(kind, 'test');
      assert.equal(json, `ci-results/${project}/results.json`);
      assert.equal(blob, `ci-results/${project}/blob-report.zip`);
      assert.deepEqual(argv, ['--no-install', 'playwright', 'test', '--config=playwright.ci.config.ts', `--project=${project}`, `--shard=${native}/4`, '--workers=1', `--output=test-results/${project}`]);
      assert.deepEqual(actual.events[index * 2 + 1], ['record', 'success', '0', `ci-results/${project}`, '/browser-ci-workflow-no-files/browser-build', String(outer), project]);
      selectors.push(`${project}:${native}`);
    });
  }
  assert.equal(selectors.length, 16);
  assert.equal(new Set(selectors).size, 16, 'Every project must cover native shards 1..4 exactly once across the four outer artifacts');
});

test('A failed early browser leg or record error cannot turn green after later passing projects', () => {
  const run = browserInvocation(jobs['client-browser']);
  for (const [failedProject, recordFailure] of [['chromium', ''], ['', 'chromium'], ['firefox', 'mobile-chrome']]) {
    const actual = stubRecipe(run.step, 1, failedProject, recordFailure);
    assert.equal(actual.status, 1, 'An ordinary runner failure or record error must survive to the final exit "$failed"');
    assert.equal(actual.events.length, 8, 'A failed test or record call must not prevent later projects from producing evidence');
    browserProjects.forEach((project, index) => {
      assert.equal(actual.events[index * 2][0], 'test');
      assert.deepEqual(actual.events[index * 2 + 1], ['record', project === failedProject ? 'failure' : 'success', project === failedProject ? '7' : '0', `ci-results/${project}`, '/browser-ci-workflow-no-files/browser-build', '1', project], 'Record the actual runner status, not the record status or aggregate step result');
    });
    assert.deepEqual(actual.events.at(-1).slice(0, 3), ['record', 'success', '0'], 'A later successful leg must not mask the earlier failure');
    assert.equal(actual.mappings.length, 4);
  }
});

test('Stable Client always runs an unskippable strict final gate with both producer results and complete report inputs', () => {
  const job = jobs.client;
  assert.equal(job.name, 'Client');
  assert.deepEqual(sorted(job.needs), ['client-browser', 'client-checks-build']);
  assert.equal(condition(job.if), 'always()');
  assert.equal(job.strategy, undefined);
  const gate = command(job, 'node', helper, 'verify-gate');
  assert.equal(condition(gate.step.if), 'always()', 'Failed setup, missing shards or partial diagnostic merges must not skip the final required checks');
  assert.ok(gate.step['continue-on-error'] === undefined || gate.step['continue-on-error'] === false);
  assert.deepEqual(Object.fromEntries(Object.entries(gate.step.env).map(([key, value]) => [key, expressions(value)])), {
    CLIENT_BUILD_RESULT: '${{needs.client-checks-build.result}}',
    CLIENT_SHARDS_RESULT: '${{needs.client-browser.result}}',
  });
  assert.deepEqual(gate.words, ['node', helper, 'verify-gate', buildPath, shardPath, literal(property(merge.object, 'reporter'))[1][1].outputFile], 'No success fallback, swallowed exit code or alternate inventory');
  assert.equal(gate.step.run.trim().split(/\r?\n/).length, 1);
  const merged = command(job, 'playwright', 'merge-reports');
  assert.ok(merged.index < gate.index);
  assert.ok(job.steps.slice(gate.index + 1).every((step) => step.uses?.split('@')[0] === 'actions/upload-artifact'), 'Strict verification is the final executable gate, not merely a diagnostic');
  const uploaded = artifact(job, 'client-verification');
  assert.equal(condition(uploaded.if), 'always()');
  assert.deepEqual(sorted(uploaded.with.path.trim().split(/\s+/)), ['client/ci-results/', 'client/playwright-report/']);
});

test('Browser helper and workflow changes trigger the maintained offline guards on main and PRs', () => {
  const offline = load(read('.github/workflows/ai-hardening.yml'));
  for (const event of ['pull_request', 'push']) {
    assert.deepEqual(offline.on[event].branches, ['main']);
    for (const path of ['.github/scripts/browser-ci*.mjs', '.github/scripts/browser-ci*.d.mts', '.github/workflows/ci.yml']) {
      assert.ok(offline.on[event].paths.includes(path), `Offline checks must cover ${event} changes to ${path}`);
    }
  }
});

test('Server and native replay checks preserve their separate fixtures and exact ownership-aware cleanup', () => {
  const job = jobs.server;
  assert.equal(job.name, 'Server');
  assert.equal(job.needs, undefined);
  assert.equal(job.strategy, undefined);
  assert.equal(job.if, undefined);
  assert.equal(job.defaults.run['working-directory'], 'server');
  assert.deepEqual(job.env, {
    DATABASE_URL: 'postgresql://e2e:e2e-local-only@127.0.0.1:15432/data_explorer_e2e',
    E2E_DATABASE_URL: 'postgresql://e2e:e2e-local-only@127.0.0.1:15432/data_explorer_e2e',
    E2E_REDIS_URL: 'redis://127.0.0.1:16379/15',
    COMPOSE_PROJECT_NAME: 'data-explorer-server-${{ github.run_id }}',
    AI_EVAL_RUNNER_CONTAINER: 'ai-eval-ci-${{ github.run_id }}-${{ github.run_attempt }}-eval-runner-1',
  });
  for (const script of ['prisma:generate', 'typecheck', 'lint', 'test:cov', 'build']) requiredStep(command(job, 'npm', 'run', script).step);
  const offline = command(job, 'node', '--test');
  for (const path of ['scripts/prisma-generate-safe.test.mjs', 'test/ai-execution-ledger-worker.test.cjs', 'scripts/ai-eval/native-replay.test.mjs', 'scripts/ai-eval/model-role-assessment.test.mjs', 'scripts/ai-eval/model-native-worker.test.mjs', 'test/ai-model-role-adapter.test.cjs', 'test/ai-model-role-live.test.cjs', 'test/ai-model-role-runner.test.cjs', 'test/ai-provider-model-catalog.test.cjs', 'test/ai-provider-model-live-runner.test.cjs']) assert.ok(offline.words.includes(path), `Retain ${path}`);
  const fixture = command(job, 'docker', 'compose', '-f', 'test/compose.e2e.yml', '-f', 'test/compose.r03.yml', '-f', 'test/compose.pipelines-postgres.e2e.yml', 'up');
  assert.ok(offline.index < fixture.index);
  assert.deepEqual(fixture.words, ['docker', 'compose', '-f', 'test/compose.e2e.yml', '-f', 'test/compose.r03.yml', '-f', 'test/compose.pipelines-postgres.e2e.yml', 'up', '-d', '--wait']);
  const native = command(job, 'docker', 'compose', '--project-name', '$project', '-f', 'test/compose.ai-eval.yml', 'up');
  assert.ok(fixture.index < native.index);
  assert.equal(native.step.id, 'native-eval-fixtures');
  assert.equal(native.step['timeout-minutes'], 4);
  assert.deepEqual(native.words, ['docker', 'compose', '--project-name', '$project', '-f', 'test/compose.ai-eval.yml', 'up', '--detach', '--wait', '--wait-timeout', '150']);
  const nativeLines = commands({ steps: [native.step] });
  const probe = one(nativeLines.filter((entry) => sequenceAt(entry.words, ['test', '-z']) === 0), 'native ownership probe');
  assert.ok(probe.line.includes('label=com.docker.compose.project=$project'));
  const owned = one(nativeLines.filter((entry) => entry.words[0] === 'printf' && entry.words[1] === 'owned=true\\n'), 'ownership output');
  assert.deepEqual(owned.words.slice(2), ['>>', '$GITHUB_OUTPUT']);
  assert.ok(nativeLines.indexOf(probe) < nativeLines.indexOf(owned));
  assert.ok(nativeLines.indexOf(owned) < nativeLines.findIndex((entry) => entry.line === native.line));
  const cleanup = command(job, 'docker', 'compose', '--project-name', '$project', '-f', 'test/compose.ai-eval.yml', 'down');
  assert.equal(condition(cleanup.step.if), "always()&&steps.native-eval-fixtures.outputs.owned=='true'");
  assert.equal(cleanup.step['timeout-minutes'], 3);
  assert.deepEqual(cleanup.words, ['docker', 'compose', '--project-name', '$project', '-f', 'test/compose.ai-eval.yml', 'down', '--volumes', '--remove-orphans']);
  for (const step of [native.step, cleanup.step]) {
    const lines = commands({ steps: [step] });
    assert.equal(step.shell, 'bash');
    assert.ok(lines.some((entry) => entry.words.includes('project=ai-eval-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}')));
    assert.ok(lines.some((entry) => sequenceAt(entry.words, ['set', '-euo', 'pipefail']) === 0));
  }
  const e2e = command(job, 'npm', 'run', 'test:e2e');
  assert.equal(e2e.step.shell, 'bash');
  assert.equal(e2e.step['timeout-minutes'], 10);
  assert.deepEqual(e2e.step.env, { TMPDIR: '${{ runner.temp }}' });
  assert.ok(words(e2e.step.run).includes('pipefail'));
  assert.deepEqual(e2e.words, ['npm', 'run', 'test:e2e', '--', '--detectOpenHandles', '--json', '--outputFile=e2e-results.json', '2>&1', '|', 'tee', 'e2e.log']);
  requiredStep(e2e.step);
  const remove = command(job, 'docker', 'compose', '-f', 'test/compose.e2e.yml', '-f', 'test/compose.r03.yml', '-f', 'test/compose.pipelines-postgres.e2e.yml', 'down');
  assert.equal(condition(remove.step.if), 'always()');
  assert.deepEqual(remove.words.slice(-3), ['down', '--volumes', '--remove-orphans']);
  assert.ok(e2e.index < cleanup.index && e2e.index < remove.index);
  const pipelines = command(job, 'npm', 'run', 'test:pipelines:postgres');
  requiredStep(pipelines.step);
  assert.ok(fixture.index < pipelines.index && pipelines.index < remove.index);
});

test('Full-stack remains a one-worker Client/Server dependent gate and container publication stays behind all gates', () => {
  const job = jobs['full-stack'];
  assert.equal(job.name, 'Full-stack browser');
  assert.deepEqual(sorted(job.needs), ['client', 'server']);
  assert.equal(job.if, undefined);
  assert.equal(job.strategy, undefined);
  assert.equal(job.env.COMPOSE_PROJECT_NAME, 'data-explorer-browser-${{ github.run_id }}');
  assert.equal(job.env.PIPELINE_POSTGRES_BROWSER, '1');
  assert.equal(literal(property(fullStack.object, 'workers')), 1);
  assert.equal(literal(property(fullStack.object, 'fullyParallel')), false);
  assert.equal(literal(property(fullStack.object, 'retries')), 0);
  assert.equal(literal(property(fullStack.object, 'testDir')), './full-stack');
  const projects = property(fullStack.object, 'projects').elements;
  assert.equal(projects.length, 1);
  assert.equal(literal(property(projects[0], 'name')), 'full-stack-chromium');
  assert.equal(device(projects[0]), 'Desktop Chrome');
  assert.deepEqual(words(clientPackage.scripts['test:full-stack']), ['playwright', 'test', '--config', 'playwright.full-stack.config.ts']);
  const run = command(job, 'npm', 'run', 'test:full-stack');
  assert.deepEqual(run.words, ['npm', 'run', 'test:full-stack', '2>&1', '|', 'tee', 'full-stack.log']);
  assert.equal(run.step.shell, 'bash');
  assert.ok(words(run.step.run).includes('pipefail'));
  requiredStep(run.step);
  command(job, 'npm', 'run', 'typecheck:browser');
  const up = command(job, 'docker', 'compose', '-f', 'server/test/compose.e2e.yml', '-f', 'server/test/compose.pipelines-postgres.e2e.yml', 'up');
  const down = command(job, 'docker', 'compose', '-f', 'server/test/compose.e2e.yml', '-f', 'server/test/compose.pipelines-postgres.e2e.yml', 'down');
  assert.ok(up.index < run.index && run.index < down.index);
  assert.equal(condition(down.step.if), 'always()');
  assert.deepEqual(down.words.slice(-3), ['down', '--volumes', '--remove-orphans']);
  const containers = jobs.containers;
  assert.deepEqual(sorted(containers.needs), ['client', 'full-stack', 'server']);
  assert.equal(containers.if, undefined);
  assert.deepEqual(containers.permissions, { contents: 'read', packages: 'write' });
  const images = matchingCommands(containers, 'docker', 'build');
  assert.equal(images.length, 3);
  assert.ok(images[0].words.includes('VITE_API_URL=$api_url'));
  assert.ok(images[0].words.includes('$image_prefix/client:${GITHUB_SHA}'));
  assert.ok(images[1].words.includes('$image_prefix/server:${GITHUB_SHA}'));
  assert.ok(images[0].step.env.PRODUCTION_API_URL.includes('vars.PRODUCTION_API_URL'));
  assert.equal(actions(containers, 'actions/download-artifact').length, 0, 'Production images must not use the mock browser build');
  const scans = actions(containers, 'aquasecurity/trivy-action');
  assert.equal(scans.length, 3);
  assert.ok(images[2].words.includes('pipeline-worker'));
  assert.ok(scans.some((step) => step.with['image-ref'].includes('/pipeline-worker:')));
  for (const scan of scans) {
    assert.equal(String(scan.with['exit-code']), '1');
    assert.equal(scan.with.severity, 'HIGH,CRITICAL');
    assert.equal(String(scan.with['ignore-unfixed']), 'true');
    assert.equal(scan.with['vuln-type'], 'os,library');
  }
  const publish = command(containers, 'docker', 'push', '$IMAGE_PREFIX/client:${GITHUB_SHA}');
  assert.equal(condition(publish.step.if), "github.event_name=='push'");
  assert.ok(scans.every((step) => containers.steps.indexOf(step) < publish.index));
});

test('Server coverage keeps the existing unit gate and requires real Pipelines integration before native replay', () => {
  const job = jobs.server;
  const unit = command(job, 'npm', 'run', 'test:cov');
  const integrated = command(job, 'node', '--experimental-vm-modules', 'node_modules/jest/bin/jest.js');
  const migrations = command(job, 'npx', 'prisma', 'migrate', 'deploy');
  const build = command(job, 'npm', 'run', 'build');
  const seal = command(job, 'node', '../.github/scripts/server-ci-artifacts.mjs', 'seal-build');
  const native = command(job, 'docker', 'compose', '--project-name', '$project', '-f', 'test/compose.ai-eval.yml', 'up');
  requiredStep(unit.step);
  requiredStep(integrated.step);
  assert.ok(unit.words.includes('--collectCoverageFrom=**/*.(t|j)s'));
  assert.ok(unit.words.includes('--collectCoverageFrom=!pipelines/**'));
  assert.deepEqual(integrated.words.slice(3), ['--coverage', '--runInBand', '--config', 'jest-ci-coverage.config.cjs']);
  assert.ok(migrations.index < unit.index && unit.index < build.index && build.index < seal.index);
  assert.ok(seal.index < integrated.index && integrated.index < native.index);
});

test('Pipelines G3 exercises the scanned candidate images before publishing and preserves failure evidence', () => {
  const job = jobs.containers;
  const run = command(job, 'node', 'server/test/run-pipeline-g3.cjs');
  assert.deepEqual(run.words, [
    'node', 'server/test/run-pipeline-g3.cjs',
    '$IMAGE_PREFIX/server:${GITHUB_SHA}', '$IMAGE_PREFIX/pipeline-worker:${GITHUB_SHA}',
    'output/pipelines-g3-ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}',
  ]);
  assert.equal(run.step.id, 'pipelines-g3');
  requiredStep(run.step);
  const setup = action(job, 'actions/setup-node');
  assert.ok(job.steps.indexOf(setup) < run.index);
  assert.equal(setup.with['node-version'], '22.23.5');
  const smoke = command(job, 'run', '--rm', '--no-deps', 'pipeline-smoke');
  assert.ok(smoke.index < run.index);
  const scans = actions(job, 'aquasecurity/trivy-action');
  assert.ok(scans.every((step) => job.steps.indexOf(step) < run.index));
  const upload = artifact(job, 'pipelines-g3');
  assert.equal(condition(upload.if), "!cancelled()&&steps.pipelines-g3.outcome!='skipped'");
  assert.equal(expressions(upload.with.name), 'pipelines-g3-' + runIdentity);
  const folder = 'output/pipelines-g3-ci-${{github.run_id}}-${{github.run_attempt}}';
  assert.deepEqual(expressions(upload.with.path).split('\n'), [
    folder + '/summary.json', folder + '/restore/summary.json', folder + '/monitoring/summary.json',
  ]);
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.equal(upload.with['retention-days'], 7);
  const publish = command(job, 'docker', 'push', '$IMAGE_PREFIX/client:${GITHUB_SHA}');
  assert.ok(run.index < job.steps.indexOf(upload) && job.steps.indexOf(upload) < publish.index);
  assert.equal(condition(publish.step.if), "github.event_name=='push'");
});

test('Pipelines image smoke stops before touching a fixture when ownership cannot be established', () => {
  const { step } = command(jobs.containers, 'run', '--rm', '--no-deps', 'pipeline-smoke');
  for (const [scenario, listedContainer, inventoryExit, expectedExit] of [
    ['unavailable inventory', '', '42', 42],
    ['existing fixture', 'fixture-container', '0', 1],
    ['empty inventory', '', '0', 0],
  ]) {
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', `
      PATH=
      docker() {
        if [ "$1" = ps ]; then
          printf '%s\n' "$SMOKE_LISTED_CONTAINER"
          return "$SMOKE_INVENTORY_EXIT"
        fi
        printf '%s\n' "$*"
      }
      ${step.run}
    `], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        IMAGE_PREFIX: 'fixture.invalid/pipelines',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '2',
        SMOKE_LISTED_CONTAINER: listedContainer,
        SMOKE_INVENTORY_EXIT: inventoryExit,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expectedExit, scenario);
    if (expectedExit === 0) {
      assert.match(result.stdout, / up --detach --wait .*[\s\S]* run --rm --no-deps pipeline-smoke[\s\S]* down --volumes --remove-orphans/);
    } else {
      assert.equal(result.stdout, '', scenario);
    }
  }
});

test('Server seals one compiled dist and publishes only after successful E2E and ownership-aware cleanup', () => {
  const job = jobs.server;
  const build = command(job, 'npm', 'run', 'build');
  assert.deepEqual(build.words, ['npm', 'run', 'build']);
  requiredStep(build.step);
  const seal = command(job, 'node', serverHelper, 'seal-build');
  assert.deepEqual(seal.words, ['node', serverHelper, 'seal-build', serverBuildPath]);
  assert.equal(workingDirectory(job, seal.step), 'server');
  requiredStep(seal.step);
  assert.equal(seal.step.run.trim().split(/\r?\n/).length, 1, 'No failed seal fallback may become a consumable artifact');
  assert.equal(action(job, 'actions/checkout').with['persist-credentials'], false);
  assert.equal(seal.index, build.index + 1, 'Seal the successful Server build before running later fixtures');
  const upload = artifact(job, 'server-build');
  requiredStep(upload);
  assert.deepEqual(Object.fromEntries(Object.entries(upload.with).map(([key, value]) => [key, key === 'name' ? expressions(value) : key === 'path' ? runtimePath(value) : value])), {
    name: `server-build-${runIdentity}`, path: serverBuildPath, 'include-hidden-files': true,
    'if-no-files-found': 'error', 'retention-days': 7,
  });
  assert.equal(job.steps.at(-1), upload, 'A failed E2E or cleanup must never publish consumable Server dist');
  const e2e = command(job, 'npm', 'run', 'test:e2e');
  const cleanup = command(job, 'docker', 'compose', '--project-name', '$project', '-f', 'test/compose.ai-eval.yml', 'down');
  const remove = command(job, 'docker', 'compose', '-f', 'test/compose.e2e.yml', '-f', 'test/compose.r03.yml', '-f', 'test/compose.pipelines-postgres.e2e.yml', 'down');
  assert.ok(seal.index < e2e.index && e2e.index < cleanup.index && e2e.index < remove.index);
  for (const step of [e2e.step, cleanup.step, remove.step]) assert.ok(step['continue-on-error'] === undefined || step['continue-on-error'] === false);
  const offline = command(job, 'node', '--test');
  assert.ok(offline.words.includes('../.github/scripts/server-ci-artifacts.test.mjs'), 'The sealed artifact rejection suite must remain registered');
  assert.equal(actions(job, 'actions/download-artifact').length, 0, 'The producer must compile its own dist rather than consume a cached artifact');
});

test('Full-stack consumes the exact Server artifact after generation instead of compiling Server again', () => {
  const job = jobs['full-stack'];
  assert.equal(action(job, 'actions/checkout').with['persist-credentials'], false);
  const serverCommands = commands(job).filter((entry) => workingDirectory(job, entry.step) === 'server');
  assert.equal(serverCommands.filter((entry) => sequenceAt(entry.words, ['npm', 'run', 'build']) >= 0).length, 0, 'Full-stack must reuse Server dist, never rebuild it');
  assert.equal(serverCommands.filter((entry) => /\b(?:nest\s+build|tsc|npm\s+(?:exec|run)\s+build(?::[\w-]+)?)\b/.test(entry.line)).length, 0, 'No alternate Server compiler or build fallback');
  const installs = matchingCommands(job, 'npm', 'ci');
  assert.deepEqual(installs.map((entry) => workingDirectory(job, entry.step)).sort(), ['client', 'server', 'server/workers/pipelines']);
  for (const entry of installs) { requiredStep(entry.step); assert.deepEqual(entry.words, ['npm', 'ci']); }
  const generate = command(job, 'npm', 'run', 'prisma:generate');
  assert.deepEqual(generate.words, ['npm', 'run', 'prisma:generate']);
  assert.equal(workingDirectory(job, generate.step), 'server');
  requiredStep(generate.step);
  const download = action(job, 'actions/download-artifact');
  assert.deepEqual(Object.fromEntries(Object.entries(download.with).map(([key, value]) => [key, key === 'path' ? runtimePath(value) : expressions(value)])), {
    name: `server-build-${runIdentity}`, path: serverBuildPath,
  });
  requiredStep(download);
  const install = command(job, 'node', serverHelper, 'install-build');
  assert.deepEqual(install.words, ['node', serverHelper, 'install-build', serverBuildPath]);
  assert.equal(workingDirectory(job, install.step), 'server');
  requiredStep(install.step);
  const typecheck = command(job, 'npm', 'run', 'typecheck:browser');
  assert.ok(installs.every((entry) => entry.index < generate.index));
  assert.ok(generate.index < install.index && job.steps.indexOf(download) < install.index && install.index < typecheck.index);
  const run = command(job, 'npm', 'run', 'test:full-stack');
  const verify = command(job, 'node', serverHelper, 'verify-installed-build');
  assert.deepEqual(verify.words, ['node', serverHelper, 'verify-installed-build', serverBuildPath]);
  assert.equal(workingDirectory(job, verify.step), 'server');
  requiredStep(verify.step);
  assert.equal(verify.index, run.index + 1, 'Check exact installed dist immediately after full-stack success, before any diagnostic uploads or cleanup');
  assert.ok(actions(job, 'actions/upload-artifact').every((step) => verify.index < job.steps.indexOf(step)));
  for (const entry of [generate, install, verify]) assert.equal(entry.step.run.trim().split(/\r?\n/).length, 1, 'No swallowed exit, alternative compilation, fallback or background install');
  const migrations = command(job, 'npx', 'prisma', 'migrate', 'deploy');
  assert.deepEqual(migrations.words, ['npx', 'prisma', 'migrate', 'deploy']);
  assert.equal(workingDirectory(job, migrations.step), 'server');
  requiredStep(migrations.step);
  assert.ok(install.index < migrations.index && migrations.index < run.index);
  assert.equal(literal(property(fullStack.object, 'globalSetup')), './full-stack/support/frontend-ready.ts');
  assert.deepEqual(literal(property(fullStack.object, 'webServer')), [
    { command: 'node ../server/test/full-stack-server.cjs', url: 'http://127.0.0.1:3001/api/health', reuseExistingServer: false, timeout: 180000, gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 } },
    { env: { VITE_API_URL: 'http://127.0.0.1:3001/api' }, command: 'npm run dev -- --host 127.0.0.1 --port 4173', url: 'http://127.0.0.1:4173/login', reuseExistingServer: false, timeout: 180000 },
  ], 'Keep separate full-stack application fixtures, not the mock browser build');
  const fixture = parseSource('server/test/full-stack-server.cjs');
  const dist = one(nodes(fixture, (node) => ts.isCallExpression(node) && member(node.expression) === 'require' && node.arguments[0]?.text === '../dist/src/main.js'), 'compiled full-stack Server fixture');
  assert.equal(literal(dist.arguments[0]), '../dist/src/main.js');
});

test('Production decisions use read-only Actions authority before any positively guarded provider steps', () => {
  for (const [path, target, provider] of deploymentWorkflows) {
    const deployment = load(read(path));
    assert.deepEqual(deployment.permissions, { contents: 'read', actions: 'read' });
    assert.ok(stringValues(deployment.env).every((value) => !value.includes('secrets.')));
    const job = Object.values(deployment.jobs)[0];
    assert.equal(job.permissions, undefined, 'The job must not widen read-only history authority');
    assert.ok(job['continue-on-error'] === undefined || job['continue-on-error'] === false);
    assert.ok(stringValues(job.env).every((value) => !value.includes('secrets.')), 'Provider secrets must not be acquired at job scope');
    const policy = one(job.steps.filter((step) => step.id === 'deployment-policy'), `${target} policy step`);
    requiredStep(policy);
    assert.equal(expressions(policy.env.GH_TOKEN), '${{secrets.GITHUB_TOKEN}}');
    assert.ok(policy.env.PRODUCTION_API_URL.includes('vars.PRODUCTION_API_URL'));
    assert.ok(Object.keys(policy.env).every((key) => ['GH_TOKEN', 'PRODUCTION_API_URL', 'FORCE_DEPLOY'].includes(key)), 'Decision validation runs without provider secrets');
    if (policy.env.FORCE_DEPLOY !== undefined) assert.match(expressions(policy.env.FORCE_DEPLOY), /^\$\{\{vars\.[A-Z_]+\}\}$/, 'Force-deploy variables pass through strictly, without truthiness or defaults');
    assert.equal(workingDirectory(job, policy) ?? '.', '.');
    const decide = command(job, 'node', deploymentPolicy, 'decide', target);
    assert.equal(decide.step, policy);
    assert.deepEqual(decide.words, ['node', deploymentPolicy, 'decide', target, deploymentPath]);
    assert.equal(policy.run.trim().split(/\r?\n/).length, 1, 'A rejected decision must not fall back to deployment');
    const providerSteps = job.steps.filter((step) => {
      const script = step.run ?? '';
      return (script.includes(provider) && !script.includes('--test')) || matchingCommands({ steps: [step] }, 'npm', 'ci').length > 0 || stringValues(step.env).some((value) => value.includes('secrets.') && !value.includes('secrets.GITHUB_TOKEN'));
    });
    assert.ok(providerSteps.length > 0);
    for (const step of providerSteps) {
      assert.equal(condition(step.if), "steps.deployment-policy.outputs.decision=='deploy'", 'Only a positive deploy decision can install, consume provider secrets, or invoke providers');
      assert.ok(job.steps.indexOf(policy) < job.steps.indexOf(step));
      assert.ok(step['continue-on-error'] === undefined || step['continue-on-error'] === false);
    }
    assert.deepEqual(job.steps.filter((step) => stringValues(step.env).some((value) => value.includes('secrets.GITHUB_TOKEN'))), [policy], 'History authority is scoped only to the validated decision step');
    assert.ok(job.steps.every((step) => !stringValues(step.with).some((value) => value.includes('secrets.'))), 'Provider secrets cannot bypass positive run-step guards through action inputs');
    if (target === 'frontend') {
      const install = command(job, 'npm', 'ci');
      assert.deepEqual(install.words, ['npm', 'ci']);
      assert.equal(workingDirectory(job, install.step), 'client');
      for (const verb of ['link', 'pull', 'build', 'deploy']) {
        const entry = command(job, 'vercel@59.6.2', verb);
        assert.equal(workingDirectory(job, entry.step), 'client');
        for (const name of ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID', 'VERCEL_TOKEN']) assert.equal(expressions(entry.step.env[name]), `\${{secrets.${name}}}`, `${verb} must declare its own provider environment`);
      }
    }
  }
});

test('Skipped production decisions publish decision-only logs, never an actual-deployment receipt', () => {
  for (const [path, target, provider] of deploymentWorkflows) {
    const job = Object.values(load(read(path)).jobs)[0];
    const decision = artifact(job, `deployment-decision-${target}`);
    requiredStep(decision);
    assert.equal(expressions(decision.with.name), `deployment-decision-${target}-\${{github.run_id}}-\${{github.run_attempt}}`);
    assert.equal(runtimePath(decision.with.path), `${deploymentPath}/decision.json`);
    assert.equal(decision.with['if-no-files-found'], 'error');
    assert.ok([30, 90].includes(decision.with['retention-days']));
    const policy = one(job.steps.filter((step) => step.id === 'deployment-policy'), `${target} policy step`);
    const actual = target === 'backend' ? command(job, 'node', '.github/scripts/deploy-render.mjs') : command(job, provider, 'deploy');
    assert.ok(actual.step.id, 'Actual deployment needs an outcome distinct from a skipped decision');
    assert.ok(job.steps.indexOf(policy) < job.steps.indexOf(decision) && job.steps.indexOf(decision) < actual.index);
    const performed = ["steps.deployment-policy.outputs.decision=='deploy'", `steps.${actual.step.id}.outcome=='success'`];
    const record = command(job, 'node', deploymentPolicy, 'record', target);
    assert.equal(actual.step.id, 'actual-deployment');
    assert.equal(record.step.id, 'deployment-receipt');
    assert.deepEqual(record.words, ['node', deploymentPolicy, 'record', target, deploymentPath]);
    assert.equal(record.step.run.trim().split(/\r?\n/).length, 1, 'Receipt input is data, never interpolated shell source or failure fallback');
    assert.deepEqual(sorted(condition(record.step.if).split('&&')), sorted(performed), 'Record only positive deployment with successful actual provider execution');
    assert.ok(record.step['continue-on-error'] === undefined || record.step['continue-on-error'] === false);
    assert.equal(workingDirectory(job, record.step) ?? '.', '.');
    assert.ok(actual.index < record.index);
    const receipt = artifact(job, `actual-deployment-${target}`);
    const guard = condition(receipt.if);
    assert.deepEqual(sorted(guard.split('&&')), sorted([...performed, `steps.${record.step.id}.outcome=='success'`]), 'Actual history requires successful provider execution and a successfully written receipt');
    assert.equal(guard.includes('always()') || guard.includes('||') || guard.includes('!'), false, 'No always/truthiness/negated skip condition may create actual deployment history');
    assert.ok(receipt['continue-on-error'] === undefined || receipt['continue-on-error'] === false);
    assert.equal(expressions(receipt.with.name), `actual-deployment-${target}-\${{github.run_id}}-\${{github.run_attempt}}`);
    assert.equal(runtimePath(receipt.with.path), `${deploymentPath}/receipt.json`);
    assert.equal(receipt.with['if-no-files-found'], 'error');
    assert.ok([30, 90].includes(receipt.with['retention-days']));
    assert.ok(job.steps.indexOf(receipt) > record.index);
    assert.equal(actions(job, 'actions/upload-artifact').length, 2, 'Decision-only skips must not publish any other successful-deploy receipt');
    assert.ok(stringValues(record.step.env).every((value) => !value.includes('secrets.')), 'Receipt writing consumes evidence, not provider secrets');
    assert.ok(job.steps.every((step) => !(step.run ?? '').includes('$GITHUB_ENV')), 'Deployment URLs must never become executable environment-file syntax');
    if (target === 'frontend') {
      assert.equal(runtimePath(record.step.env.DEPLOYMENT_URL_FILE), `${deploymentPath}/deployment-url.txt`);
      assert.equal(record.step.env.DEPLOYMENT_URL, undefined);
      assert.ok(shellLines(actual.step).includes('printf \'%s\\n\' "$deployment_url" > "$RUNNER_TEMP/deployment-policy/deployment-url.txt"'), 'Transport captured provider output in a data file for Node validation');
    } else {
      assert.equal(record.step.env.DEPLOYMENT_URL_FILE, undefined);
      assert.equal(record.step.env.DEPLOYMENT_URL, actual.step.env.PRODUCTION_API_URL);
    }
  }
});

test('Production workflows still deploy only a successful CI main push and check out the exact verified SHA', () => {
  const verifiedSha = '${{github.event.workflow_run.head_sha}}';
  for (const [path, id] of [['.github/workflows/deploy-frontend.yml', 'deploy-vercel'], ['.github/workflows/deploy-production.yml', 'deploy-render']]) {
    const deployment = load(read(path));
    assert.deepEqual(deployment.on, { workflow_run: { workflows: ['CI'], types: ['completed'], branches: ['main'] } });
    assert.deepEqual(deployment.permissions, { contents: 'read', actions: 'read' });
    assert.equal(deployment.concurrency['cancel-in-progress'], false);
    assert.deepEqual(Object.keys(deployment.jobs), [id]);
    const job = deployment.jobs[id];
    assert.equal(job.environment, 'production');
    assert.deepEqual(sorted(condition(job.if).split('&&')), sorted([
      "github.event.workflow_run.conclusion=='success'",
      "github.event.workflow_run.event=='push'",
      "github.event.workflow_run.head_branch=='main'",
    ]));
    const checkout = action(job, 'actions/checkout');
    assert.equal(expressions(checkout.with.ref), verifiedSha);
    assert.equal(checkout.with['fetch-depth'], 0, 'Decision ancestry must use complete history for the exact verified CI head');
    assert.equal(checkout.with['persist-credentials'], false);
    assert.ok(actions(job, 'actions/download-artifact').every((step) => !stringValues(step.with).some((value) => /(?:browser-build|browser-shard|server-build)-/.test(value))), 'CD must not reuse mock browser dist or CI Server build artifacts; validated helper-managed history downloads are separate');
    if (id === 'deploy-render') {
      const deploy = command(job, 'node', '.github/scripts/deploy-render.mjs');
      assert.equal(expressions(deploy.step.env.COMMIT_SHA), verifiedSha);
      assert.equal(expressions(deploy.step.env.RENDER_DEPLOY_HOOK_URL), '${{secrets.RENDER_DEPLOY_HOOK_URL}}');
    } else {
      const build = command(job, 'vercel@59.6.2', 'build');
      const deploy = command(job, 'vercel@59.6.2', 'deploy');
      assert.ok(build.words.includes('VITE_API_URL=$api_url'));
      assert.ok(build.words.includes('--prod'));
      assert.ok(deploy.words.includes('--prebuilt') && deploy.words.includes('--prod'));
      assert.ok(build.index < deploy.index);
      assert.ok(stringValues(job.env).every((value) => !value.includes('secrets.')), 'Provider secrets must be scoped to positively gated deployment steps');
    }
  }
});
