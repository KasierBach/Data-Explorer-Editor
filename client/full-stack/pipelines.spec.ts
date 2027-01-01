import { expect, test, type Page } from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { waitForFixtureLoginSlot } from './support/fixture-login';

const server = fileURLToPath(new URL('../../server/', import.meta.url));
const serverRequire = createRequire(join(server, 'package.json'));
const { PrismaClient }: typeof import('../../server/node_modules/@prisma/client') =
    serverRequire('@prisma/client');
const { PrismaPg }: typeof import('../../server/node_modules/@prisma/adapter-pg') =
    serverRequire('@prisma/adapter-pg');
const bcrypt: typeof import('../../server/node_modules/bcryptjs') = serverRequire('bcryptjs');
const { createE2eEnvironment } = serverRequire('./test/e2e-environment.cjs');
const fixture = createE2eEnvironment(process.env);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: fixture.DATABASE_URL }) });
const fixtureRoot = resolve(process.env.PIPELINE_WORKER_ROOT ?? '');
const email = 'pipeline-browser-' + randomUUID() + '@example.test';
const password = 'PipelineBrowser!123';
const exec = promisify(execFile);
let userId: string | undefined;
let ownsRoot = false;
let worker: ChildProcess | undefined;
let workerClosed: Promise<void> | undefined;

function startPipelineWorker() {
    if (worker?.exitCode === null) return;
    worker = spawn(process.execPath, [join(server, 'dist/src/pipelines/pipeline-worker.main.js')], {
        env: { ...fixture, PIPELINE_WORKER_ROOT: fixtureRoot },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    worker.stdout?.resume();
    worker.stderr?.resume();
    workerClosed = new Promise((resolveClosed) => worker?.once('close', () => resolveClosed()));
}

async function loginPipelineFixture(page: Page) {
    await page.goto('/login');
    await page.getByLabel(/^Email$/).fill(email);
    await page.getByLabel(/^(Password|Mật khẩu)$/).fill(password);
    await waitForFixtureLoginSlot();
    const login = page.waitForResponse((response) =>
        response.url().endsWith('/api/auth/login') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^(Sign in with email|Đăng nhập bằng Email)$/ }).click();
    const response = await login;
    expect(response.status()).toBe(200);
    const body: { data?: { access_token?: string }; access_token?: string } = await response.json();
    const token = body.data?.access_token ?? body.access_token;
    if (!token) throw new Error('Fixture login did not return an access token');
    await expect(page).toHaveURL(/sql-explorer/);
    await page.getByRole('button', { name: 'EN', exact: true }).click();
    return token;
}

async function connectFixturePostgres(page: Page, token: string, data: Record<string, string | number | boolean>) {
    const response = await page.request.post('http://127.0.0.1:3001/api/connections', {
        headers: { Authorization: `Bearer ${token}`, 'X-Requested-With': 'XMLHttpRequest' },
        data: { type: 'postgres', host: '127.0.0.1', allowQueryExecution: true, ...data },
    });
    expect(response.status()).toBe(201);
    const payload: { data: { id: string } } = await response.json();
    return payload.data.id;
}

async function expectPipelineRunStatus(runId: string, status: 'SUCCEEDED' | 'FAILED') {
    await expect.poll(async () => {
        const run = await prisma.pipelineRun.findUnique({
            where: { id: runId },
            select: { status: true },
        });
        return run?.status;
    }, { timeout: 20_000 }).toBe(status);
}

test.beforeAll(async () => {
    if (
        dirname(fixtureRoot) !== resolve(tmpdir()) ||
        !/^data-explorer-pipeline-browser-[a-f0-9-]{36}$/.test(basename(fixtureRoot))
    ) {
        throw new Error('Invalid browser pipeline fixture directory');
    }
    await mkdir(fixtureRoot);
    ownsRoot = true;
    await exec(process.execPath, [join(server, 'workers/pipelines/prepare-samples.cjs'), fixtureRoot], {
        timeout: 10_000,
        windowsHide: true,
    });
    const user = await prisma.user.create({
        data: {
            email,
            password: await bcrypt.hash(password, 4),
            provider: 'local',
            role: 'user',
            language: 'en',
            isOnboarded: true,
            isEmailVerified: true,
            legalAcceptedAt: new Date(),
            securityAlerts: false,
        },
    });
    userId = user.id;
});

test.afterAll(async () => {
    if (worker?.exitCode === null) worker.kill();
    await workerClosed;
    try {
        if (userId) await prisma.user.delete({ where: { id: userId } });
    } finally {
        await prisma.$disconnect();
        if (
            ownsRoot &&
            !(await lstat(fixtureRoot)).isSymbolicLink() &&
            dirname(await realpath(fixtureRoot)) === (await realpath(tmpdir()))
        ) {
            await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 3 });
        }
    }
});

test('cancels, retries and publishes a saved pipeline through the real worker', async ({ page }, testInfo) => {
    await loginPipelineFixture(page);
    await page.goto('/pipelines');
    await page.getByRole('link', { name: 'Saved pipelines' }).click();
    await page.getByRole('textbox', { name: 'Pipeline name' }).fill('Order quality fixture');
    await page.getByRole('button', { name: 'Create from template' }).click();
    await expect(page.getByRole('heading', { name: 'Order quality fixture' })).toBeVisible();
    await page.getByRole('button', { name: 'Run pipeline', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Queued', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel run', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Cancelled', exact: true })).toBeVisible();

    startPipelineWorker();
    const cancelledUrl = page.url();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => page.url()).not.toBe(cancelledUrl);
    await page.reload();
    const retryRunId = new URL(page.url()).searchParams.get('run');
    if (!retryRunId) throw new Error('Reload lost the selected retry');
    await expectPipelineRunStatus(retryRunId, 'SUCCEEDED');
    await expect(page.getByRole('heading', { name: 'Succeeded', exact: true })).toBeVisible();
    await expect(page.getByText(/Version 1 · Attempt 2/).first()).toBeVisible();

    const executed = page.getByRole('table', { name: 'Steps in the executed version' });
    await executed.getByRole('button', { name: 'Join datasets', exact: true }).click();
    await expect(executed.getByRole('row').filter({ hasText: 'Join datasets' })).toContainText('Matched 2');
    await expect(page.getByRole('table', { name: 'Step data preview' })).toContainText('Desk');
    await page.getByRole('button', { name: 'Publish output', exact: true }).click();
    await page.getByRole('button', { name: 'View published output', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Published output preview' })).toContainText('1840000.00');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download Parquet', exact: true }).click();
    const downloaded = await download;
    const localFile = await downloaded.path();
    expect((await readFile(localFile)).subarray(0, 4).toString('ascii')).toBe('PAR1');
    await downloaded.delete();

    const published = await prisma.pipelinePublication.findUniqueOrThrow({
        where: { runId: retryRunId },
        select: { revision: true },
    });
    expect(published.revision).toBe(1);
    await testInfo.attach('synthetic-demo', {
        contentType: 'application/json',
        body: JSON.stringify({
            cancelledRunId: new URL(cancelledUrl).searchParams.get('run'),
            publishedRunId: retryRunId,
            publicationRevision: published.revision,
            verifiedAmount: '1840000.00',
        }),
    });
});

test('keeps the prior publication when a new revision fails a quality rule', async ({ page }, testInfo) => {
    const token = await loginPipelineFixture(page);
    const headers = { Authorization: `Bearer ${token}`, 'X-Requested-With': 'XMLHttpRequest' };
    async function post<T>(path: string, data: Record<string, unknown>): Promise<T> {
        const response = await page.request.post('http://127.0.0.1:3001/api/pipelines' + path, { headers, data });
        expect(response.status(), path).toBe(201);
        const payload: { data: T } = await response.json();
        return payload.data;
    }

    // Seed this test through the real API and worker so it can run by itself.
    const orders = await post<{ id: string }>('/datasets', { name: 'Quality orders', kind: 'SAMPLE_ORDERS' });
    const output = await post<{ id: string }>('/datasets', { name: 'Quality output', kind: 'PARQUET_OUTPUT' });
    const pipeline = await post<{ id: string; revision: number }>('', {
        name: 'Quality revision fixture',
        graph: {
            format: 1,
            steps: [
                { id: 'orders', kind: 'source', datasetId: orders.id },
                { id: 'valid', kind: 'filter', input: 'orders', equals: false },
                {
                    id: 'summary',
                    kind: 'aggregate',
                    input: 'valid',
                    groupBy: ['product_id'],
                    metrics: [{ op: 'sum', column: 'amount', as: 'revenue' }],
                },
                { id: 'quality', kind: 'quality', input: 'summary', rule: 'minRows', minimum: 1 },
                { id: 'output', kind: 'output', input: 'quality', datasetId: output.id },
            ],
        },
    });
    const pipelinePath = '/' + pipeline.id;
    await post(pipelinePath + '/versions', { revision: pipeline.revision });
    startPipelineWorker();
    const publishedRun = await post<{ id: string }>(pipelinePath + '/runs', {
        revision: pipeline.revision,
        idempotencyKey: randomUUID(),
    });
    await expectPipelineRunStatus(publishedRun.id, 'SUCCEEDED');
    await post(pipelinePath + '/runs/' + publishedRun.id + '/publish', { expectedRevision: 0 });

    await page.setViewportSize({ width: 390, height: 844 });
    const saved = new URLSearchParams({ view: 'saved', pipeline: pipeline.id, run: publishedRun.id });
    await page.goto('/pipelines?' + saved);
    await expect(page.getByRole('heading', { name: 'Succeeded', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Pipeline flow', exact: true }).click();
    await page
        .getByRole('list', { name: 'Pipeline steps' })
        .getByRole('button', { name: /Quality check/ })
        .click();
    await page.getByRole('spinbutton', { name: 'Minimum rows', exact: true }).fill('2');
    const previousUrl = page.url();
    await page.getByRole('button', { name: 'Save and run', exact: true }).click();
    await expect.poll(() => page.url()).not.toBe(previousUrl);
    const failedRunId = new URL(page.url()).searchParams.get('run');
    if (!failedRunId) throw new Error('Run URL did not include the saved revision run');
    await expectPipelineRunStatus(failedRunId, 'FAILED');
    await expect(page.getByRole('heading', { name: 'Failed', exact: true })).toBeVisible();
    await expect(page.getByText('The data failed a quality rule.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish output', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: /Succeeded.*Version 1.*Attempt 1/ }).click();
    await expect(page.getByRole('heading', { name: 'Succeeded', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'View published output', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Published output preview' })).toContainText('1840000.00');
    await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
        .toBeLessThanOrEqual(1);
    const publicationState = await prisma.pipelineDataset.findUniqueOrThrow({
        where: { id: output.id },
        select: { publishedRevision: true, activePublicationRevision: true },
    });
    expect(publicationState).toEqual({ publishedRevision: 1, activePublicationRevision: 1 });
    const failed = await prisma.pipelineRun.findUniqueOrThrow({
        where: { id: failedRunId },
        select: { errorCode: true, failedStepId: true, revision: true },
    });
    expect(failed).toEqual({ errorCode: 'QUALITY_FAILED', failedStepId: 'quality', revision: 2 });
    await testInfo.attach('quality-failure', {
        contentType: 'application/json',
        body: JSON.stringify({
            publishedRunId: publishedRun.id,
            publicationRevision: publicationState.publishedRevision,
            verifiedAmount: '1840000.00',
            failedRunId,
            failed,
        }),
    });
});

test('T41 builds from a real PostgreSQL table and reads the published analytics dashboard', async ({ page }) => {
    test.skip(process.env.PIPELINE_POSTGRES_BROWSER !== '1', 'Requires the isolated PL-08 source and analytics fixture.');
    const token = await loginPipelineFixture(page);
    const sourceConnection = await connectFixturePostgres(page, token, {
        name: 'PG pipeline source', port: 15433, database: 'data_explorer_pipeline_source',
        username: 'pipeline_reader', password: 'pipeline-reader-fixture', readOnly: true,
    });
    const targetConnection = await connectFixturePostgres(page, token, {
        name: 'PG pipeline analytics', port: 15434, database: 'data_explorer_pipeline_target',
        username: 'pipeline_writer', password: 'pipeline-writer-fixture',
    });
    await page.reload();
    const instance = page.getByRole('combobox', { name: 'Select Instance', exact: true });
    await instance.click();
    await page.getByRole('option').filter({ has: page.getByText('PG pipeline source', { exact: true }) }).click();
    const tree = page.getByRole('tree', { name: 'Schema tree', exact: true });
    await tree.getByRole('treeitem', { name: 'fixture_input', exact: true }).click();
    await tree.getByRole('treeitem', { name: 'Tables', exact: true }).click();
    await tree.getByRole('treeitem', { name: 'orders', exact: true }).dblclick();
    const earlierRuns = await prisma.pipelineRun.count();
    await page.getByRole('link', { name: 'Create pipeline from table' }).click();
    await expect(page.getByLabel('Source connection', { exact: true })).toHaveValue(sourceConnection);
    await expect(page.getByLabel('Source database', { exact: true })).toHaveValue('data_explorer_pipeline_source');
    await expect(page.getByLabel('Source schema', { exact: true })).toHaveValue('fixture_input');
    await expect(page.getByLabel('Source table', { exact: true })).toHaveValue('orders');
    expect(await prisma.pipelineRun.count()).toBe(earlierRuns);
    await page.getByRole('textbox', { name: 'Pipeline name' }).fill('Order analytics dashboard');
    await page.getByRole('checkbox', { name: /Use the orders join/ }).check();
    await page.getByLabel('Destination type', { exact: true }).selectOption('postgres');
    await page.getByLabel('Destination connection', { exact: true }).selectOption(targetConnection);
    await page.getByLabel('Destination schema', { exact: true }).fill('fixture_output');
    await page.getByRole('button', { name: 'Create draft', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Order analytics dashboard', exact: true })).toBeVisible();
    await expect(page.getByText('PostgreSQL · data_explorer_pipeline_source.fixture_input.orders', { exact: true })).toBeVisible();
    await expect(page.getByText('PostgreSQL · data_explorer_pipeline_target.fixture_output', { exact: true })).toBeVisible();
    startPipelineWorker();
    await page.getByRole('button', { name: 'Run pipeline', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Succeeded', exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Publish output', exact: true }).click();
    await page.getByRole('link', { name: 'Open dashboard', exact: true }).click();
    const table = page.getByRole('table', { name: 'Published PostgreSQL data' });
    await expect(table).toContainText('1840000.00');
    await expect(table).toContainText('90071992547409.93');
    const dashboardUrl = page.url();
    await expect(page.getByText(/Version 1 · Published/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(table).toContainText('Desk');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await expect(page.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: 'SQL', exact: true }).click();
    await expect(page).toHaveURL(/\/sql-explorer$/);
    await instance.click();
    await page.getByRole('option').filter({ has: page.getByText('PG pipeline analytics', { exact: true }) }).click();
    await expect(instance).toHaveText('PG pipeline analytics');
    await page.goto(dashboardUrl);
    await expect(table).toContainText('1840000.00');
    await page.getByRole('link', { name: 'Back to Pipelines', exact: true }).click();
    await expect(page.getByText('PostgreSQL · data_explorer_pipeline_source.fixture_input.orders', { exact: true })).toBeVisible();
    await expect(page.getByText('PostgreSQL · data_explorer_pipeline_target.fixture_output', { exact: true })).toBeVisible();
});


test('PL-09 and PL-10 configure a checkpoint, schedule, and bounded backfill', async ({ page }) => {
    test.skip(process.env.PIPELINE_POSTGRES_BROWSER !== '1', 'Requires the isolated PostgreSQL fixture.');
    const token = await loginPipelineFixture(page);
    const source = await connectFixturePostgres(page, token, {
        name: 'Incremental source fixture', port: 15433, database: 'data_explorer_pipeline_source',
        username: 'pipeline_reader', password: 'pipeline-reader-fixture', readOnly: true,
    });
    const target = await connectFixturePostgres(page, token, {
        name: 'Incremental target fixture', port: 15434, database: 'data_explorer_pipeline_target',
        username: 'pipeline_writer', password: 'pipeline-writer-fixture',
    });
    await page.goto('/pipelines?view=saved');
    await page.getByLabel('Source type', { exact: true }).selectOption('postgres');
    await page.getByLabel('Source connection', { exact: true }).selectOption(source);
    await page.getByLabel('Source schema', { exact: true }).fill('fixture_input');
    await page.getByLabel('Source table', { exact: true }).fill('orders');
    await page.getByLabel('Destination type', { exact: true }).selectOption('postgres');
    await page.getByLabel('Destination connection', { exact: true }).selectOption(target);
    await page.getByLabel('Destination schema', { exact: true }).fill('fixture_output');
    await page.getByRole('textbox', { name: 'Pipeline name' }).fill('Orders incremental');
    await page.getByRole('checkbox', { name: /Use the orders join/ }).check();
    await page.getByRole('button', { name: 'Create draft', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Orders incremental', exact: true })).toBeVisible();
    const inspector = page.getByRole('complementary', { name: 'Step settings' });
    await expect(inspector.getByLabel('Sync mode')).toHaveValue('full');
    await inspector.getByRole('button', { name: 'Check source schema', exact: true }).click();
    await expect(inspector.getByRole('status')).toContainText('Schema matches');
    await inspector.getByLabel('Sync mode').selectOption('incremental');
    await expect(inspector.getByLabel('Watermark column')).toHaveValue('ordered_at');
    await inspector.getByLabel('Late-arrival lookback').selectOption('60');

    startPipelineWorker();
    await page.getByRole('button', { name: 'Save and run', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Succeeded', exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Publish output', exact: true }).click();
    await page.getByRole('link', { name: 'Open dashboard', exact: true }).click();
    const table = page.getByRole('table', { name: 'Published PostgreSQL data' });
    await expect(table).toContainText('1840000.00');
    await page.getByRole('link', { name: 'Back to Pipelines', exact: true }).click();
    await page.getByRole('button', { name: 'Pipeline flow', exact: true }).click();
    await expect(inspector.getByText('Published checkpoint', { exact: true })).toBeVisible();
    await expect(inspector.getByText('2026-12-02 17:00:00+00', { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByRole('button', { name: 'Pipeline flow', exact: true }).click();
    await expect(inspector.getByLabel('Sync mode')).toHaveValue('incremental');
    await expect(inspector.getByLabel('Late-arrival lookback')).toHaveValue('60');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.getByRole('button', { name: 'Schedule', exact: true }).click();
    await page.getByLabel('IANA time zone', { exact: true }).fill('UTC');
    await page.getByLabel('Local time', { exact: true }).fill('06:00');
    await page.getByRole('button', { name: 'Save schedule', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Resume schedule', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Resume schedule', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Next run' })).toBeVisible();
    await page.getByRole('button', { name: 'Pause schedule', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Paused' })).toBeVisible();
    await page.getByLabel('From (UTC)', { exact: true }).fill('2026-12-03T06:00');
    await page.getByLabel('Until (UTC)', { exact: true }).fill('2026-12-04T06:00');
    await page.getByRole('button', { name: 'Preview backfill', exact: true }).click();
    await expect(page.getByRole('list', { name: 'Planned backfill intervals' })).toContainText('2026-12-02 06:00 UTC');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.getByRole('button', { name: 'Queue backfill (1)', exact: true }).click();
    await expect(page.getByText('Data interval · Backfill', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Succeeded', exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Publish output', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Pipeline flow', exact: true }).click();
    await expect(inspector.getByText('2026-12-02 17:00:00+00', { exact: true })).toBeVisible();
    await inspector.getByRole('button', { name: 'Rebuild in a new version', exact: true }).click();
    await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save and run', exact: true })).toBeEnabled();
});


test('PL-12 lets a signed-out visitor run only the synthetic guest demo', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/api/pipelines')) requests.push(request.method() + ' ' + request.url());
    });
    await page.goto('/pipelines-demo?view=saved');
    await expect(page.getByRole('heading', { name: 'Phân tích đơn hàng', exact: true })).toBeVisible();
    await expect(page.getByText('12 đơn hàng mô phỏng', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Pipeline đã lưu', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'English', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Order analysis', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Run sample', exact: true }).click();
    await expect(page.getByText('Completed #1', { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Runs', exact: true }).click();
    await expect(page.getByText('Completed #1', { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    expect(requests).toEqual([]);
    const guest = await page.request.get('http://127.0.0.1:3001/api/pipelines');
    expect(guest.status()).toBe(401);
    await page.goto('/pipelines?view=saved');
    await expect(page).toHaveURL(/\/login/);
});
