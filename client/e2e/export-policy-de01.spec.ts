import { expect, test, type Page } from '@playwright/test';
import { mockAuthenticatedApi, seedPersistedWorkspace } from './support/authenticated-api';

const tableId = 'db:analytics.schema:public.table:items';
const connectionId = 'connection-e2e';
const rows = [{ id: 1, note: 'synthetic export row' }];
const columns = ['id', 'note'];
const cases = [
  { name: 'owner with exports allowed', flags: { isOwner: true, allowImportExport: true }, allowed: true },
  { name: 'shared reader with exports disabled', flags: { isOwner: false, allowImportExport: false }, allowed: false },
  { name: 'read-only connection', flags: { isOwner: true, readOnly: true, allowImportExport: true }, allowed: false },
];

async function openWorkspace(page: Page, flags: { isOwner?: boolean; allowImportExport?: boolean; readOnly?: boolean }, grid: boolean) {
  const tab = grid
    ? { id: 'grid-test', title: 'items', type: 'table', metadata: { tableId, connectionId, database: 'analytics' } }
    : { id: 'query-test', title: 'Export test', type: 'query', metadata: { sql: 'SELECT 1' } };
  const connections = [{
    id: connectionId, name: 'Analytics fixture', type: 'postgres', host: 'fixture', database: 'analytics',
    allowQueryExecution: true, lastHealthStatus: 'healthy', ...flags,
  }];
  await seedPersistedWorkspace(page, {
    lang: 'en', connections, activeConnectionId: connectionId, activeDatabase: 'analytics',
    tabs: [tab], activeTabId: tab.id, isSidebarOpen: false, isAiPanelOpen: false, isResultPanelOpen: !grid,
  });
  await mockAuthenticatedApi(page);
  await page.route('http://localhost:3001/api/**', async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fallback();
    const path = new URL(request.url()).pathname;
    const headers = { 'access-control-allow-origin': 'http://127.0.0.1:4173', 'access-control-allow-credentials': 'true' };
    if (path === '/api/connections') return route.fulfill({ headers, json: connections });
    if (path === '/api/metadata/full') {
      return route.fulfill({ headers, json: {
        columns: columns.map(name => ({ name, type: name === 'id' ? 'integer' : 'text', isPrimaryKey: name === 'id' })),
      } });
    }
    if (path === '/api/query' || path === '/api/query/table-window') {
      return route.fulfill({ headers, json: { columns, rows, rowCount: 1, hasNextPage: false, countStatus: 'skipped' } });
    }
    return route.fallback();
  });
  await page.goto('/sql-explorer');
}

for (const { name, flags, allowed } of cases) {
  test(`query export follows policy for ${name}`, async ({ page }) => {
    await openWorkspace(page, flags, false);
    await page.getByRole('button', { name: 'Execute', exact: true }).click();
    await expect(page.getByText('synthetic export row', { exact: true })).toBeVisible();
    const exportButton = page.getByRole('button', { name: 'Export current page', exact: true });
    if (!allowed) {
      await expect(exportButton).toBeDisabled();
      return;
    }
    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    expect(download.suggestedFilename()).toMatch(/^query_result_\d+\.csv$/);
  });
}

for (const width of [1280, 640]) {
  test(`blocked grid exports stay disabled at ${width}px while rows are readable`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openWorkspace(page, { allowImportExport: false }, true);
    const row = page.getByRole('row', { name: /synthetic export row/ });
    await expect(row).toBeVisible();
    expect(await row.evaluate(element => element.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
    })))).toBe(true);
    const menu = width < 769 ? 'Actions' : 'Export';
    await page.getByRole('button', { name: menu, exact: true }).click();
    for (const name of ['CSV', 'JSON', 'SQL (INSERT)']) {
      await expect(page.getByRole('menuitem', { name, exact: true })).toBeDisabled();
    }
  });
}
