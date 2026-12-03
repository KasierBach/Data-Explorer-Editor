import { expect, test, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mockAuthenticatedApi, seedPersistedWorkspace } from './support/authenticated-api';

const databaseId = 'db:analytics';
const schemaId = `${databaseId}.schema:public`;
const tablesId = `${schemaId}.folder:tables`;
const hierarchy = {
  root: [
    { id: databaseId, name: 'analytics', type: 'database', hasChildren: true },
    { id: 'db:archive', name: 'archive', type: 'database', hasChildren: false },
  ],
  [databaseId]: [{ id: schemaId, name: 'public', type: 'schema', hasChildren: true }],
  [schemaId]: [{ id: tablesId, name: 'Tables', type: 'folder', hasChildren: true }],
  [tablesId]: [
    { id: `${schemaId}.table:accounts`, name: 'accounts', type: 'table', hasChildren: false },
    { id: `${schemaId}.table:events`, name: 'events', type: 'table', hasChildren: false },
  ],
};

async function openWorkspace(page: Page, sidebarOpen: boolean) {
  await mockAuthenticatedApi(page);
  await page.route('http://localhost:3001/api/**', async route => {
    const method = route.request().method();
    const pathname = new URL(route.request().url()).pathname;
    const respond = (json: unknown) => route.fulfill({
      headers: { 'access-control-allow-origin': 'http://127.0.0.1:4173', 'access-control-allow-credentials': 'true' },
      json,
    });
    if (pathname === '/api/metadata/hierarchy' && method === 'POST') {
      const { parentId } = route.request().postDataJSON() as { parentId?: string };
      return respond(hierarchy[(parentId ?? 'root') as keyof typeof hierarchy] ?? []);
    }
    if (pathname === '/api/metadata/full' && method === 'GET') {
      return respond({ columns: [{ name: 'id', type: 'integer', isPrimaryKey: true }] });
    }
    if (pathname === '/api/query/table-window' && method === 'POST') {
      return respond({ columns: ['id'], rows: [{ id: 900001 }], rowCount: 1, hasNextPage: false, countStatus: 'skipped' });
    }
    return route.fallback();
  });
  await seedPersistedWorkspace(page, {
    lang: 'en', activeConnectionId: 'connection-e2e', activeDatabase: 'analytics',
    isSidebarOpen: sidebarOpen, isAiPanelOpen: false, isResultPanelOpen: true, expandedNodes: [],
    tabs: [{ id: 'keyboard-query', title: 'Keyboard query', type: 'query', metadata: { sql: 'SELECT 1', resultHeight: 250 } }],
    activeTabId: 'keyboard-query',
  });
  await page.goto('/sql-explorer');
  await expect(page.getByRole('main')).toBeVisible({ timeout: 15_000 });
}

async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let index = 0; index < 45; index += 1) {
    const direction = await target.evaluate(element => {
      const active = document.activeElement;
      if (active === element) return 'focused';
      return active && (active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING)
        ? 'Shift+Tab'
        : 'Tab';
    });
    if (direction === 'focused') return;
    await page.keyboard.press(direction);
  }
  const active = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 250));
  await expect(target, `Current focus ${active}`).toBeFocused();
}

test('DE-10 schema tree supports a single Tab stop, arrows, expansion and opening a table', async ({ page, isMobile }) => {
  await openWorkspace(page, !isMobile);
  const tree = page.getByRole('tree', { name: 'Schema tree', exact: true });
  const analytics = tree.getByRole('treeitem', { name: 'analytics', exact: true });
  const archive = tree.getByRole('treeitem', { name: 'archive', exact: true });

  if (isMobile) {
    const explorer = page.getByRole('button', { name: 'Explorer', exact: true });
    await expect(tree).toHaveCount(0);
    await page.getByRole('button', { name: 'Hide Results', exact: true }).focus();
    await page.keyboard.press('Shift+Tab');
    await expect(explorer).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(analytics).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(tree).toHaveCount(0);
    await expect(explorer).toBeFocused();
    await page.keyboard.press('Enter');
  } else {
    await expect(analytics).toHaveAttribute('tabindex', '0');
    const searchMode = page.getByRole('button', { name: 'Use global search', exact: true });
    await searchMode.focus();
    await expect(searchMode).toBeFocused();
    await page.keyboard.press('Tab');
  }

  await expect(analytics).toBeFocused();
  await expect(tree.locator('[role="treeitem"][tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(archive).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(analytics).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(analytics).toHaveAttribute('aria-expanded', 'true');
  const schema = tree.getByRole('treeitem', { name: 'public', exact: true });
  await expect(schema).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(schema).toBeFocused();
  await page.keyboard.press('Enter');
  const tables = tree.getByRole('treeitem', { name: 'Tables', exact: true });
  await expect(tables).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(tables).toBeFocused();
  await page.keyboard.press('ArrowRight');
  const accounts = tree.getByRole('treeitem', { name: 'accounts', exact: true });
  await expect(accounts).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(accounts).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tables).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tables).toHaveAttribute('aria-expanded', 'false');
  await expect(accounts).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(accounts).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(accounts).toBeFocused();

  const scan = await new AxeBuilder({ page }).include('[role="tree"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations.filter(violation => ['critical', 'serious'].includes(violation.impact ?? ''))).toEqual([]);

  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Close accounts', exact: true })).toBeVisible();
  await expect(page.getByRole('separator', { name: 'Query result height' })).toHaveCount(0);
  if (isMobile) {
    await expect(tree).toHaveCount(0);
    await expect(page.getByRole('main')).toBeFocused();
  } else {
    await expect(accounts).toBeFocused();
  }

  const tabList = page.getByRole('button', { name: 'Tab list', exact: true });
  await tabTo(page, tabList);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Keyboard query', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tabList).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Keyboard query', exact: true }).press('Enter');
  await expect(tabList).toBeFocused();
  await expect(page.getByRole('separator', { name: 'Query result height' })).toBeVisible();
  if (!isMobile) {
    await tabTo(page, accounts);
    await expect(accounts).toBeFocused();
  }
});

test('DE-10 splitter exposes bounds and resize actions with keyboard focus', async ({ page, isMobile }) => {
  await openWorkspace(page, false);
  const splitter = page.getByRole('separator', { name: 'Query result height', exact: true });
  const result = page.getByRole('tab', { name: /^(Data Output|Data)$/ });
  await expect(splitter).toBeVisible();
  await expect(splitter).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(splitter).toHaveAttribute('aria-valuemin', '0');
  await expect(splitter).toHaveAttribute('aria-valuenow', '250');
  await result.focus();
  await expect(result).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(splitter).toBeFocused();
  await expect(splitter).toBeFocused();

  await page.keyboard.press('ArrowUp');
  await expect(splitter).toHaveAttribute('aria-valuenow', '274');
  await page.keyboard.press('ArrowDown');
  await expect(splitter).toHaveAttribute('aria-valuenow', '250');

  if (!isMobile) {
    const bounds = await splitter.boundingBox();
    if (!bounds) throw new Error('Splitter has no pointer target');
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 - 40);
    await page.mouse.up();
    await expect(splitter).toHaveAttribute('aria-valuenow', '290');
  }

  const maximum = Number(await splitter.getAttribute('aria-valuemax'));
  expect(maximum).toBeGreaterThan(274);
  await page.keyboard.press('End');
  await expect(splitter).toHaveAttribute('aria-valuenow', String(maximum));
  await page.keyboard.press('ArrowUp');
  await expect(splitter).toHaveAttribute('aria-valuenow', String(maximum));
  if (isMobile) {
    await page.setViewportSize({ width: 720, height: 390 });
    await expect.poll(async () => Number(await splitter.getAttribute('aria-valuemax'))).toBeLessThan(maximum);
    await expect.poll(async () => await splitter.getAttribute('aria-valuenow') === await splitter.getAttribute('aria-valuemax'))
      .toBe(true);
  }
  const restoredHeight = await splitter.getAttribute('aria-valuenow');
  await page.keyboard.press('Home');
  await expect(splitter).toHaveAttribute('aria-valuenow', '0');
  await expect(result).toHaveCount(0);
  await expect(splitter).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(splitter).toHaveAttribute('aria-valuenow', restoredHeight!);
  await expect(result).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('textbox', { name: 'Editor content', exact: true })).toBeFocused();
});
