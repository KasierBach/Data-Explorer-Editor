import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mockAuthenticatedApi, seedPersistedWorkspace } from './support/authenticated-api';

async function openPreview(page: Page, state: Record<string, unknown> = {}) {
  await mockAuthenticatedApi(page);
  await seedPersistedWorkspace(page, {
    lang: 'en',
    theme: 'light',
    isSidebarOpen: false,
    isAiPanelOpen: false,
    ...state,
  });
  await page.goto('/pipelines');
}

test('requires authentication before exposing the Pipelines workspace', async ({ page, baseURL }) => {
  await page.route('http://localhost:3001/api/**', async route => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': new URL(baseURL ?? 'http://127.0.0.1:4173').origin,
          'access-control-allow-credentials': 'true',
          'access-control-allow-methods': 'POST, GET, OPTIONS',
          'access-control-allow-headers': 'Authorization, Content-Type, X-Requested-With',
        },
      });
      return;
    }

    await route.fulfill({
      status: 401,
      headers: {
        'access-control-allow-origin': new URL(baseURL ?? 'http://127.0.0.1:4173').origin,
        'access-control-allow-credentials': 'true',
      },
      json: { message: 'Authentication required' },
    });
  });

  const response = await page.goto('/pipelines');

  expect(response?.status()).toBe(200);
  expect(await response?.headerValue('x-robots-tag')).toBe('noindex, nofollow');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: 'Order analysis' })).toHaveCount(0);
});

test('PL-12 public demo ignores private view requests and runs locally with accessible language controls', async ({ page }) => {
  const privateRequests: string[] = [];
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/pipelines') || url.pathname.startsWith('/api/connections')) {
      privateRequests.push(url.pathname);
    }
    await route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
  });
  const response = await page.goto('/pipelines-demo?view=dashboard&dataset=private');
  expect(response?.status()).toBe(200);
  expect(await response?.headerValue('x-robots-tag')).toBe('noindex, nofollow');
  await expect(page.getByRole('heading', { name: 'Phân tích đơn hàng', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tiếng Việt', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const english = page.getByRole('button', { name: 'English', exact: true });
  await english.focus();
  await page.keyboard.press('Enter');
  await expect(english).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[lang="en"] main').getByRole('heading', { name: 'Order analysis', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Run sample', exact: true }).click();
  const runs = page.getByRole('button', { name: 'Runs', exact: true });
  if (await runs.isVisible()) await runs.click();
  await expect(page.getByText('Completed #1', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  const audit = await new AxeBuilder({ page }).include('main').analyze();
  expect(audit.violations.filter(item => item.impact === 'critical' || item.impact === 'serious')).toEqual([]);
  expect(privateRequests).toEqual([]);
});

test('switches workspaces with a stable visible center and no horizontal overflow', async ({ page }) => {
  await mockAuthenticatedApi(page);
  await seedPersistedWorkspace(page, { lang: 'en', theme: 'dark', isSidebarOpen: false, isAiPanelOpen: false });
  await page.goto('/sql-explorer');

  const rail = page.getByTestId('workspace-mode-switcher');
  const header = page.getByTestId('workspace-header');
  const center = () => rail.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.left + rect.width / 2;
  });
  await expect(header.getByRole('button', { name: 'SQL', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const sqlCenter = await center();

  await header.getByRole('button', { name: 'NoSQL', exact: true }).click();
  await expect(page).toHaveURL(/\/nosql-explorer$/);
  await expect(header.getByRole('button', { name: 'NoSQL', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => Math.abs(await center() - sqlCenter)).toBeLessThanOrEqual(1);

  const pipelines = header.getByRole('button', { name: 'Pipelines', exact: true });
  await pipelines.focus();
  await expect(pipelines).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/pipelines$/);
  await expect(page.getByRole('heading', { name: 'Order analysis' })).toBeVisible();
  await expect(pipelines).toHaveAttribute('aria-current', 'page');
  await expect.poll(async () => Math.abs(await center() - sqlCenter)).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});

test('runs the preview end to end with a changed grouping and without posting a data job', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET' && request.method() !== 'OPTIONS' && /^\/api\/(query|migration|pipelines|dashboards)(\/|$)/.test(pathname)) {
      writes.push(pathname);
    }
  });

  await openPreview(page);
  await expect(page.getByRole('heading', { name: 'Order analysis' })).toBeVisible();
  const preview = page.getByRole('table', { name: 'Data preview for the selected step' });
  const viewTabs = page.locator('[aria-label="Workspace views"]');
  const isCompact = await viewTabs.isVisible();
  const results = page.getByRole('region', { name: 'Data and runs' });
  const runButton = page.getByRole('button', { name: 'Run sample', exact: true });

  if (isCompact) await viewTabs.getByRole('button', { name: 'Data', exact: true }).click();
  await expect(preview.getByRole('row')).toHaveCount(6);
  await expect(preview.getByRole('row').filter({ hasText: '2026-12-02' })).toContainText('1,960,000');
  await runButton.click();
  await expect(results.getByText('Completed #1', { exact: true })).toBeVisible();
  await expect(results.getByText('12 source rows · 10 retained rows · 5 output groups')).toBeVisible();

  if (isCompact) await viewTabs.getByRole('button', { name: 'Flow', exact: true }).click();
  await page.getByRole('button', { name: 'Filter orders', exact: true }).click();
  await page.getByRole('checkbox', { name: /Exclude cancelled orders/ }).filter({ visible: true }).uncheck();
  await page.getByRole('button', { name: 'Aggregate', exact: true }).click();
  await page.getByRole('combobox', { name: /Group by/ }).filter({ visible: true }).selectOption('channel');
  if (isCompact) {
    await viewTabs.getByRole('button', { name: 'Data', exact: true }).click();
  } else {
    await results.getByRole('button', { name: 'Preview', exact: true }).click();
  }
  await expect(preview.getByRole('row')).toHaveCount(4);
  await expect(preview.getByRole('row').filter({ hasText: 'Marketplace' })).toContainText('2,510,000');

  await runButton.click();
  await expect(results.getByText('Completed #2', { exact: true })).toBeVisible();
  await expect(results.getByText('12 source rows · 12 retained rows · 3 output groups')).toBeVisible();
  await expect(results.getByText('12 source rows · 10 retained rows · 5 output groups')).toBeVisible();
  expect(writes).toEqual([]);
});

for (const [lang, source, destination, node, dataset, settings] of [
  ['en', 'Sample data', 'Preview', 'Source data', 'Sample orders', 'Step settings'],
  ['vi', 'Dữ liệu mẫu', 'Xem trước', 'Nguồn dữ liệu', 'Đơn hàng mẫu', 'Cấu hình bước'],
]) {
  test(`T26 shows the sample source and preview destination in ${lang}`, async ({ page }) => {
    await openPreview(page, { lang });
    const main = page.getByRole('main');
    const titleArea = main.locator('header').first();
    await expect(titleArea.getByText(source, { exact: true })).toBeVisible();
    await expect(titleArea.getByText(destination, { exact: true })).toBeVisible();

    const sourceNode = main.getByRole('button', { name: node, exact: true });
    await expect(sourceNode).toHaveAccessibleDescription(dataset);
    await sourceNode.click();
    const desktopInspector = page.getByRole('complementary', { name: settings });
    const inlineInspector = main.locator('details', { has: page.getByText(settings, { exact: true }) });
    await expect(desktopInspector.or(inlineInspector).filter({ visible: true }).getByText(dataset, { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 360, height: 800 });
    await expect(titleArea.getByText(source, { exact: true })).toBeVisible();
    await expect(titleArea.getByText(destination, { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  });
}

test('reveals step settings in a short viewport and preserves keyboard focus', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 508 });
  await openPreview(page);

  const filter = page.getByRole('button', { name: 'Filter orders', exact: true });
  const setting = page.getByRole('checkbox', { name: /Exclude cancelled orders/ }).filter({ visible: true });
  await filter.press('Enter');
  await expect(filter).toBeFocused();
  await expect(setting).toBeVisible();
  await expect(setting).not.toBeInViewport();

  if (testInfo.project.use.hasTouch) await filter.tap();
  else await filter.click();
  await expect(setting).toBeInViewport({ ratio: 1 });
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
});

test('T33 shows per-step counts, rejected orders and a blocked output while keeping previous results', async ({ page }, testInfo) => {
  await openPreview(page);
  await expect(page.getByRole('heading', { name: 'Order analysis' })).toBeVisible();
  const resultPanel = page.getByRole('region', { name: 'Data and runs' });
  const views = page.locator('[aria-label="Workspace views"]');
  const compact = await views.isVisible();
  const run = page.getByRole('button', { name: 'Run sample', exact: true });

  await run.click();
  const first = resultPanel.getByRole('region', { name: 'Run details #1' });
  const steps = first.getByRole('table', { name: 'Execution steps' });
  const filter = steps.getByRole('row', { name: /Filter orders/ });
  await expect(steps.getByRole('row')).toHaveCount(6);
  await expect(filter.getByRole('cell').nth(0)).toHaveText('12 rows');
  await expect(filter.getByRole('cell').nth(1)).toHaveText('10 rows');
  const aggregate = steps.getByRole('row', { name: /Aggregate/ });
  await expect(aggregate.getByRole('cell').nth(1)).toHaveText('5 groups');
  await first.getByText('Rejected rows in this run (2)').click();
  await expect(first.getByText('DH-1003')).toBeVisible();
  await expect(first.getByText('DH-1008')).toBeVisible();

  if (compact) {
    const flowView = views.getByRole('button', { name: 'Flow', exact: true });
    await flowView.scrollIntoViewIfNeeded();
    await expect(flowView).toBeInViewport({ ratio: 1 });
    if (testInfo.project.use.hasTouch) await flowView.tap();
    else await flowView.click();
    await expect(flowView).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByRole('button', { name: 'Quality check', exact: true }).click();
  await page.getByRole('combobox', { name: 'Minimum retained rows' }).filter({ visible: true }).selectOption('11');
  await run.click();
  const second = resultPanel.getByRole('region', { name: 'Run details #2' });
  const failedTrace = second.getByRole('table', { name: 'Execution steps' });
  await expect(second.getByRole('status')).toContainText('10/11 required rows');
  await expect(failedTrace.getByRole('row', { name: /Quality check/ })).toContainText('Failed');
  await expect(failedTrace.getByRole('row', { name: /Output table/ })).toContainText('Blocked');
  await expect(second.getByText(/^Run output/)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  await resultPanel.getByRole('button', { name: /Completed #1/ }).click();
  await first.getByText('Run output (5)').click();
  const saved = first.getByRole('table', { name: 'Saved output of this run' });
  await expect(saved.getByRole('row').filter({ hasText: '2026-12-02' })).toContainText('1,960,000');
});

for (const theme of ['light', 'dark'] as const) {
  test('Vietnamese sample has accessible named controls and no serious axe findings in ' + theme, async ({ page }) => {
    await page.addInitScript(selectedTheme => localStorage.setItem('vite-ui-theme', selectedTheme), theme);
    await openPreview(page, { lang: 'vi', theme });
    const main = page.getByRole('main', { name: 'Phân tích đơn hàng' });
    await expect(main).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'vi');
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
    const aggregate = main.getByRole('button', { name: 'Tổng hợp', exact: true });
    await aggregate.focus();
    await expect(aggregate).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(aggregate).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('combobox', { name: /Nhóm theo/ }).filter({ visible: true })).toBeVisible();

    const scanMain = () => new AxeBuilder({ page })
      .include('main[aria-labelledby="pipeline-title"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    const scan = await scanMain();
    expect(scan.violations.filter(violation => violation.impact === 'critical' || violation.impact === 'serious')).toEqual([]);

    await main.getByRole('button', { name: 'Kiểm chất lượng', exact: true }).click();
    await page.getByRole('combobox', { name: 'Số dòng giữ lại tối thiểu' }).filter({ visible: true }).selectOption('11');
    await main.getByRole('button', { name: 'Chạy thử', exact: true }).click();
    await expect(main.getByRole('region', { name: 'Chi tiết lượt chạy #1' }).getByRole('status')).toContainText('10/11');
    const runScan = await scanMain();
    expect(runScan.violations.filter(violation => violation.impact === 'critical' || violation.impact === 'serious')).toEqual([]);
  });
}

test('opens the saved Pipelines workspace in Vietnamese without shifting the navigation', async ({ page }) => {
  await openPreview(page, { lang: 'vi' });
  await page.route('http://localhost:3001/api/pipelines**', async route => {
    await route.fulfill({
      status: route.request().method() === 'OPTIONS' ? 204 : 200,
      ...(route.request().method() === 'OPTIONS' ? {} : { json: [] }),
      headers: {
        'access-control-allow-origin': 'http://127.0.0.1:4173',
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers': 'Authorization, Content-Type, X-Requested-With',
      },
    });
  });
  const rail = page.getByTestId('workspace-mode-switcher');
  const center = () => rail.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.left + rect.width / 2;
  });
  await expect(page.getByRole('heading', { name: 'Phân tích đơn hàng' })).toBeVisible();
  const sampleCenter = await center();
  await page.getByRole('link', { name: 'Pipeline đã lưu', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tạo pipeline', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tạo từ mẫu' })).toBeDisabled();
  await expect.poll(async () => Math.abs(await center() - sampleCenter)).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  const scan = await new AxeBuilder({ page }).include('main[aria-label="Pipeline đã lưu"]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations.filter(violation => violation.impact === 'critical' || violation.impact === 'serious')).toEqual([]);
});

test('paginates a published PostgreSQL output and constrains wide rows to the dashboard table', async ({ page, baseURL }) => {
  await openPreview(page);
  await page.route('http://localhost:3001/api/pipelines/datasets/dashboard-fixture/publications/1/rows?**', async route => {
    const headers = {
      'access-control-allow-origin': new URL(baseURL ?? 'http://127.0.0.1:4173').origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'Authorization, Content-Type, X-Requested-With',
    };
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    const rows = Array.from({ length: Math.min(25, 26 - offset) }, (_, index) => [
      'Order ' + (offset + index + 1),
      index === 0 ? 'NorthEastWarehouse'.repeat(12) : null,
      '525000.00',
      'Output fixture',
    ]);
    await route.fulfill({
      headers,
      json: {
        datasetId: 'dashboard-fixture',
        name: 'Published sales',
        revision: 1,
        publishedAt: '2026-12-13T00:00:00Z',
        columns: ['Reference', 'Warehouse location', 'Total amount', 'Notes'].map(name => ({ name, type: 'VARCHAR' })),
        rows,
        totalRows: 26,
        offset,
        limit: 25,
        cellTextLimit: 1024,
      },
    });
  });
  await page.goto('/pipelines?view=dashboard&dataset=dashboard-fixture&revision=1');
  const table = page.getByRole('table', { name: 'Published PostgreSQL data' });
  await expect(page.getByRole('heading', { name: 'Published sales' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Order 1', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(table.getByRole('cell', { name: 'Order 26', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
  await page.reload();
  await expect(table.getByRole('cell', { name: 'Order 26', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  const scan = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations.filter(violation => violation.impact === 'critical' || violation.impact === 'serious')).toEqual([]);
});
