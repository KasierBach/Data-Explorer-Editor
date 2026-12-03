import { expect, test, type Download, type Locator, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseCsv } from '../src/core/utils/csv';
import { waitForFixtureLoginSlot } from './support/fixture-login';

const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
const { PrismaClient }: typeof import('../../server/node_modules/@prisma/client') = serverRequire('@prisma/client');
const { PrismaPg }: typeof import('../../server/node_modules/@prisma/adapter-pg') = serverRequire('@prisma/adapter-pg');
const { Pool }: typeof import('../../server/node_modules/@types/pg') = serverRequire('pg');
const bcrypt: typeof import('../../server/node_modules/bcryptjs') = serverRequire('bcryptjs');
const { createE2eEnvironment } = serverRequire('./test/e2e-environment.cjs');
const fixtureEnv = createE2eEnvironment(process.env);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: fixtureEnv.DATABASE_URL }) });
const database = new Pool({ connectionString: fixtureEnv.DATABASE_URL });
const suffix = randomUUID().replaceAll('-', '');
const queryTable = `r10_browser_query_${suffix}`;
const rowTable = `r10_browser_rows_${suffix}`;
const transferSource = `de04_source_${suffix}`;
const transferTarget = `de04_target_${suffix}`;
const unsupportedEngineEmail = `r10-browser-unsupported-${suffix}@example.com`;
const emails = [`r10-browser-a-${suffix}@example.com`, `r10-browser-b-${suffix}@example.com`, unsupportedEngineEmail];
const password = 'R10Browser!Passw0rd';
const api = 'http://127.0.0.1:3001/api';
const connectionName = `R10 Browser ${suffix}`;
const savedName = `R10 Saved ${suffix}`;

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel(/^Email$/).fill(email);
  await page.getByLabel(/^(Password|Mật khẩu)$/).fill(password);
  await waitForFixtureLoginSlot();
  const loginResponse = page.waitForResponse(response => response.url() === `${api}/auth/login` && response.request().method() === 'POST');
  await page.getByRole('button', { name: /^(Sign in with email|Đăng nhập bằng Email)$/ }).click();
  const response = await loginResponse;
  expect(response.status()).toBe(200);
  const payload: { data?: { access_token?: string }; access_token?: string } = await response.json();
  const token = payload.data?.access_token ?? payload.access_token;
  if (typeof token !== 'string' || !token) throw new Error('UI login did not return an access token');
  await expect(page).toHaveURL(/sql-explorer/);
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  return token;
}

async function tabTo(page: Page, target: Locator) {
  for (let index = 0; index < 120; index += 1) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    const backwards = await target.evaluate(element => {
      const active = document.activeElement;
      return Boolean(active && active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING);
    });
    await page.keyboard.press(backwards ? 'Shift+Tab' : 'Tab');
  }
  await expect(target).toBeFocused();
}

async function typeField(page: Page, field: Locator, value: string) {
  await tabTo(page, field);
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(value);
}

async function replaceSql(page: Page, sql: string) {
  await page.locator('.monaco-editor .view-lines').first().click();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(sql);
}

async function selectFixtureConnection(page: Page, name: string) {
  const selector = page.getByRole('combobox', { name: 'Select Instance', exact: true });
  await selector.click();
  await page.getByRole('option').filter({ has: page.getByText(name, { exact: true }) }).click();
  await expect(selector).toHaveText(name);
}

test.beforeAll(async () => {
  const hashed = await bcrypt.hash(password, 4);
  for (const email of emails) {
    await prisma.user.create({ data: {
      email, password: hashed, provider: 'local', role: 'user', language: 'en',
      isOnboarded: true, isEmailVerified: true, legalAcceptedAt: new Date(), securityAlerts: false,
    } });
  }
  for (const table of [queryTable, rowTable]) {
    await database.query(`CREATE TABLE "${table}" (id TEXT PRIMARY KEY, note TEXT NOT NULL)`);
    await database.query(`INSERT INTO "${table}" VALUES ('001', 'first'), ('1', 'second')`);
  }
});

test.afterAll(async () => {
  try {
    for (const table of [queryTable, rowTable, transferSource, transferTarget]) {
      await database.query(`DROP TABLE IF EXISTS "${table}"`);
    }
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    expect((await database.query('SELECT email FROM "User" WHERE email = ANY($1)', [emails])).rows).toEqual([]);
  } finally {
    await database.end();
    await prisma.$disconnect();
  }
});

test('shows confirmed rows and requires target review after a real migration fails in its second batch', async ({ page }) => {
  await database.query(`
    CREATE TABLE "${transferSource}" (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
    CREATE TABLE "${transferTarget}" (id INTEGER PRIMARY KEY CHECK (id <= 2000), note TEXT NOT NULL);
    INSERT INTO "${transferSource}" SELECT n, 'row-' || n FROM generate_series(1, 2005) AS n;
  `);
  const token = await login(page, emails[0]);
  const name = `${connectionName}-transfer`;
  const connection = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: {
      name, type: 'postgres', host: '127.0.0.1', port: 15432, username: 'e2e',
      password: 'e2e-local-only', database: 'data_explorer_e2e',
      allowQueryExecution: true, allowImportExport: true, allowSchemaChanges: true,
    },
  });
  expect(connection.status()).toBe(201);
  const connectionId = (await connection.json()).data.id;
  await page.reload();
  await page.getByRole('combobox', { name: 'Select Instance', exact: true }).click();
  await page.getByRole('option', { name: new RegExp(`^${name}`) }).click();
  await page.getByText(/^public$/i).first().click();
  await page.getByText(/^Tables$/i).first().click();
  await page.getByText(transferSource, { exact: true }).first().dblclick();
  await page.getByRole('button', { name: 'Transfer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Data Transfer Hub' })).toBeVisible();
  await page.locator('select').filter({ has: page.getByRole('option', { name: 'Select connection...' }) }).last().selectOption(connectionId);
  await page.getByPlaceholder('Schema (e.g. public)').last().fill('public');
  await page.getByPlaceholder('Table name').last().fill(transferTarget);
  await page.getByRole('button', { name: 'Start Transfer', exact: true }).click({ timeout: 20_000 });
  await expect(page.getByText('Target Needs Review', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/2[,.]?000 rows confirmed by target/)).toBeVisible();
  await expect(page.getByText('Up to 5 additional rows may have been written.')).toBeVisible();
  await expect(page.getByText(`data_explorer_e2e / public.${transferTarget}`, { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Transfer', exact: true })).toHaveCount(0);
  const rows = await database.query(`SELECT count(*)::int AS count, min(id) AS first, max(id) AS last FROM "${transferTarget}"`);
  expect(rows.rows).toEqual([{ count: 2000, first: 1, last: 2000 }]);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Transfer', exact: true }).click();
  await expect(page.getByText('Target Needs Review', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'I Checked the Target', exact: true })).toBeVisible();
});

test('real login, connection, query save/reload and destructive cancel/confirm', async ({ page }) => {
  await login(page, emails[0]);
  await page.getByRole('heading', { name: /^(New Connection|Kết nối mới)$/ }).click();
  const connectionDialog = page.getByRole('dialog');
  await connectionDialog.getByPlaceholder('e.g. Production DB').fill(connectionName);
  await connectionDialog.getByRole('tab', { name: 'Connection String (URI)', exact: true }).click();
  await connectionDialog.getByLabel('Paste URI / Connection String', { exact: true }).fill('postgresql://e2e:e2e-local-only@127.0.0.1:15432/data_explorer_e2e');
  await connectionDialog.getByRole('button', { name: 'Parse & Fill Form', exact: true }).click();
  const createdResponse = page.waitForResponse(response => response.url() === `${api}/connections` && response.request().method() === 'POST');
  await connectionDialog.getByRole('button', { name: /^(Save & Connect|Lưu & Kết nối)$/ }).click();
  expect((await createdResponse).status()).toBe(201);
  await expect(connectionDialog).not.toBeVisible();
  await page.getByRole('combobox').filter({ hasText: connectionName }).waitFor();
  await page.getByRole('heading', { name: /^(New Query|Truy vấn mới)$/ }).click();
  const sql = `SELECT * FROM "${queryTable}" ORDER BY id`;
  await replaceSql(page, sql);
  await page.getByRole('button', { name: 'Execute', exact: true }).click();
  await expect(page.getByText('first', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+S');
  const saveDialog = page.getByRole('dialog');
  await saveDialog.getByPlaceholder('e.g. Revenue by week').fill(savedName);
  const savedResponse = page.waitForResponse(response => response.url() === `${api}/saved-queries` && response.request().method() === 'POST');
  await saveDialog.getByRole('button', { name: /^(Save query|Lưu truy vấn)$/ }).click();
  expect((await savedResponse).status()).toBe(201);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Execute', exact: true })).toBeVisible();
  await expect(page.locator('.monaco-editor .view-lines')).toContainText(queryTable);
  expect(await prisma.savedQuery.findMany({ where: { name: savedName }, select: { sql: true } })).toEqual([{ sql }]);
  await replaceSql(page, `DELETE FROM "${queryTable}"`);
  await page.getByRole('button', { name: 'Execute', exact: true }).click();
  const warning = page.getByRole('dialog');
  await warning.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect((await database.query(`SELECT id FROM "${queryTable}" ORDER BY id`)).rows).toEqual([{ id: '001' }, { id: '1' }]);
  await page.getByRole('button', { name: 'Execute', exact: true }).click();
  const confirmedResponse = page.waitForResponse(response => response.url() === `${api}/query` && response.request().method() === 'POST' && response.request().postDataJSON().confirmed === true);
  await warning.getByRole('button', { name: 'I reviewed this, run anyway', exact: true }).click();
  expect((await confirmedResponse).status()).toBe(201);
  expect((await database.query(`SELECT * FROM "${queryTable}"`)).rows).toEqual([]);
});

test('real keyboard login, connection, query save and Profile round-trip', async ({ page }) => {
  await page.goto('/login');
  const emailField = page.getByLabel(/^Email$/);
  await expect(emailField).toBeVisible();
  await typeField(page, emailField, emails[0]);
  await typeField(page, page.getByLabel(/^(Password|Mật khẩu)$/), password);
  await tabTo(page, page.getByRole('button', { name: /^(Sign in with email|Đăng nhập bằng Email)$/ }));
  await waitForFixtureLoginSlot();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/sql-explorer/);
  await tabTo(page, page.getByRole('button', { name: 'EN', exact: true }));
  await page.keyboard.press('Enter');

  const keyboardConnectionName = `${connectionName}-keyboard`;
  await tabTo(page, page.getByRole('button', { name: /New Connection Connect to a new/ }));
  await page.keyboard.press('Enter');
  const connectionDialog = page.getByRole('dialog');
  await expect(connectionDialog).toBeVisible();
  await typeField(page, connectionDialog.getByLabel('Display Name', { exact: true }), keyboardConnectionName);
  await typeField(page, connectionDialog.getByRole('textbox', { name: 'Host', exact: true }), '127.0.0.1');
  await typeField(page, connectionDialog.getByRole('textbox', { name: 'Port', exact: true }), '15432');
  await typeField(page, connectionDialog.getByRole('textbox', { name: 'Username', exact: true }), 'e2e');
  await typeField(page, connectionDialog.getByLabel('Password', { exact: true }), 'e2e-local-only');
  await typeField(page, connectionDialog.getByRole('textbox', { name: 'Database', exact: true }), 'data_explorer_e2e');
  await tabTo(page, connectionDialog.getByRole('button', { name: 'Save & Connect', exact: true }));
  const connectionCreated = page.waitForResponse(response => response.url() === `${api}/connections` && response.request().method() === 'POST');
  await page.keyboard.press('Enter');
  expect((await connectionCreated).status()).toBe(201);
  await expect(connectionDialog).not.toBeVisible();
  const instance = page.getByRole('combobox', { name: 'Select Instance', exact: true });
  await tabTo(page, instance);
  await page.keyboard.press('Enter');
  const option = page.getByRole('option', { name: new RegExp(`^${keyboardConnectionName}`) });
  await expect(option).toBeVisible();
  for (let index = 0; index < 20; index += 1) {
    if (await option.evaluate(element => element === document.activeElement)) break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(option).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(instance).toContainText(keyboardConnectionName);

  await page.keyboard.press('Control+KeyN');
  await expect(page.getByRole('button', { name: 'Execute', exact: true })).toBeVisible();
  const editor = page.getByRole('textbox', { name: 'Editor content', exact: true });
  const sql = 'SELECT 42 AS keyboard_value';
  await typeField(page, editor, sql);
  await page.keyboard.press('Control+Enter');
  const resultCell = page.locator('button[data-result-column="keyboard_value"][data-result-row="0"]');
  await expect(resultCell).toBeVisible();
  await expect(resultCell).toHaveText('42');
  await page.keyboard.press('Control+KeyS');
  const saveDialog = page.getByRole('dialog');
  await expect(saveDialog).toBeVisible();
  const keyboardSavedName = `${savedName}-keyboard`;
  await typeField(page, saveDialog.getByLabel('Display name', { exact: true }), keyboardSavedName);
  await tabTo(page, saveDialog.getByRole('button', { name: 'Save query', exact: true }));
  const querySaved = page.waitForResponse(response => response.url() === `${api}/saved-queries` && response.request().method() === 'POST');
  await page.keyboard.press('Enter');
  expect((await querySaved).status()).toBe(201);
  await expect(saveDialog).not.toBeVisible();
  expect(await prisma.savedQuery.findMany({ where: { name: keyboardSavedName }, select: { sql: true } })).toEqual([{ sql }]);

  await editor.press('Escape');
  await editor.press('Control+KeyM');
  await tabTo(page, page.getByRole('button', { name: 'Profile', exact: true }));
  await page.keyboard.press('Enter');
  await tabTo(page, page.getByRole('menuitem', { name: /^Profile/ }));
  await page.keyboard.press('Enter');
  const profileDialog = page.getByRole('dialog');
  await expect(profileDialog.getByLabel('Email Address', { exact: true })).toHaveValue(emails[0]);
  await tabTo(page, profileDialog.getByRole('button', { name: 'Security', exact: true }));
  await page.keyboard.press('Enter');
  await expect(profileDialog.getByText('Not supported yet', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(profileDialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Profile', exact: true })).toBeFocused();
});

test('real typed row mutation and another user cannot read or write the private connection', async ({ page, browser }) => {
  const token = await login(page, emails[0]);
  const connection = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: { name: `${connectionName}-rows`, type: 'postgres', host: '127.0.0.1', port: 15432,
      username: 'e2e', password: 'e2e-local-only', database: 'data_explorer_e2e', allowQueryExecution: true },
  });
  expect(connection.status()).toBe(201);
  const connectionId = (await connection.json()).data.id;
  await page.reload();
  await page.getByRole('combobox').filter({ hasText: connectionName }).click();
  await page.getByRole('option', { name: new RegExp(`^${connectionName}-rows`) }).click();
  await page.getByText(/^public$/i).first().click();
  await page.getByText(/^Tables$/i).first().click();
  await page.getByText(rowTable, { exact: true }).first().dblclick();
  await page.getByRole('button', { name: 'Edit Data', exact: true }).click();
  await page.getByRole('textbox', { name: 'note, row 1', exact: true }).fill('changed');
  const write = page.waitForResponse(response => response.url() === `${api}/query/row` && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: /Save Changes/ }).click();
  const written = await write;
  expect(written.status()).toBe(200);
  expect(written.request().postDataJSON().identity).toEqual([{ column: 'id', value: '001' }]);
  expect((await database.query(`SELECT * FROM "${rowTable}" ORDER BY id`)).rows).toEqual([{ id: '001', note: 'changed' }, { id: '1', note: 'second' }]);
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    const otherToken = await login(other, emails[1]);
    await expect(other.getByText(`${connectionName}-rows`, { exact: true })).toHaveCount(0);
    const headers = { Authorization: `Bearer ${otherToken}`, 'x-requested-with': 'XMLHttpRequest' };
    const deniedRead = await other.request.post(`${api}/query`, { headers, data: { connectionId, sql: `SELECT * FROM "${rowTable}"` } });
    expect([403, 404]).toContain(deniedRead.status());
    const deniedWrite = await other.request.patch(`${api}/query/row`, { headers, data: {
      connectionId, schema: 'public', table: rowTable, pkColumn: 'id', pkValue: '001',
      identity: [{ column: 'id', value: '001' }], updates: { note: 'stolen' },
    } });
    expect([403, 404]).toContain(deniedWrite.status());
    expect((await database.query(`SELECT note FROM "${rowTable}" WHERE id = '001'`)).rows).toEqual([{ note: 'changed' }]);
  } finally {
    await otherContext.close();
  }
});

test('real billing availability keeps checkout closed when the server has no configured payment provider', async ({ page }) => {
  await login(page, emails[0]);
  await page.getByRole('button', { name: 'Profile', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Profile/ }).click();
  const dialog = page.getByRole('dialog');
  const availability = page.waitForResponse(response => response.url() === `${api}/billing/checkout-options`);
  await dialog.getByRole('button', { name: 'Billing & Plan', exact: true }).click();
  const response = await availability;
  expect(response.status()).toBe(200);
  expect((await response.json()).data).toEqual([
    { planCode: 'pro_monthly', providers: [] },
    { planCode: 'pro_yearly', providers: [] },
  ]);
  await expect(dialog.getByRole('status')).toHaveText('No payment methods are currently available for Pro plans.');
  await expect(dialog.getByRole('button', { name: /monthly with|yearly with/i })).toHaveCount(0);
});

test('labels a real saved Redis connection before selection and clears an older NoSQL choice', async ({ page }) => {
  const token = await login(page, unsupportedEngineEmail);
  const redisName = `Redis workspace fixture ${suffix}`;
  const response = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: { name: redisName, type: 'redis', host: '127.0.0.1', port: 16379, database: '12', tls: false },
  });
  expect(response.status()).toBe(201);
  const id = (await response.json()).data.id as string;
  await page.evaluate(connectionId => {
    const stored = JSON.parse(localStorage.getItem('data-explorer-storage') ?? '{"state":{}}');
    stored.state.nosqlActiveConnectionId = connectionId;
    localStorage.setItem('data-explorer-storage', JSON.stringify(stored));
  }, id);
  const redisRequests: string[] = [];
  page.on('request', request => {
    if (request.url().startsWith(api) && request.url().includes(id)) redisRequests.push(request.url());
  });
  await page.goto('/nosql-explorer');

  const selector = page.getByRole('combobox', { name: 'Select Instance', exact: true });
  await expect(selector).toHaveText('Select Instance');
  await expect(page.getByText('No active connection', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create database', exact: true })).toBeDisabled();
  await selector.click();
  const redis = page.getByRole('option', { name: new RegExp(redisName) });
  await expect(redis).toHaveAttribute('aria-disabled', 'true');
  await expect(redis).toContainText('Redis workspace unavailable');
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('data-explorer-storage') ?? '{"state":{}}');
    return stored.state.nosqlActiveConnectionId;
  })).toBeNull();
  expect(redisRequests).toEqual([]);

  const connectionsLoaded = page.waitForResponse(candidate =>
    candidate.url() === `${api}/connections` && candidate.request().method() === 'GET',
  );
  await page.goto('/sql-explorer');
  expect((await connectionsLoaded).status()).toBe(200);
  await expect(selector).toHaveText('Select Instance');
  await expect(page.getByRole('heading', { name: 'New Connection', exact: true })).toBeVisible();
});

test('real SQLite Test and Save describe the server path and leave the SQL workspace unopened', async ({ page }) => {
  await login(page, unsupportedEngineEmail);
  const sqliteName = `SQLite fixture ${suffix}`;
  await page.getByRole('heading', { name: 'New Connection', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const sqlite = dialog.getByTitle('SQLite');
  await expect(sqlite).toContainText('Workspace unavailable');
  await sqlite.click();
  await dialog.getByLabel('Display Name', { exact: true }).fill(sqliteName);

  const path = dialog.getByLabel('Server SQLite File Path', { exact: true });
  await expect(path).toHaveAccessibleDescription(/Test closes that handle/);
  await path.fill(':memory:');
  const testResponse = page.waitForResponse(response => response.url() === `${api}/connections/test` && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Test Connection', exact: true }).click();
  const tested = await testResponse;
  expect(tested.status()).toBe(201);
  expect((await tested.json()).data).toMatchObject({ status: 'healthy' });
  await expect(dialog.getByText(/Connection Successful/)).toBeVisible();

  const saveResponse = page.waitForResponse(response => response.url() === `${api}/connections` && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Save Connection', exact: true }).click();
  const saved = await saveResponse;
  expect(saved.status()).toBe(201);
  expect((await saved.json()).data).toMatchObject({ name: sqliteName, type: 'sqlite', database: ':memory:' });
  await expect(dialog).not.toBeVisible();
  const selector = page.getByRole('combobox', { name: 'Select Instance', exact: true });
  await expect(selector).toHaveText('Select Instance');
  await selector.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option', { name: sqliteName })).toHaveCount(0);
});

test('real SQL Format reports parser errors and keeps the exact draft until formatting succeeds', async ({ page }) => {
  const token = await login(page, emails[1]);
  const formatConnection = `Format fixture ${suffix}`;
  const created = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: { name: formatConnection, type: 'postgres', host: '127.0.0.1', port: 15432,
      username: 'e2e', password: 'e2e-local-only', database: 'data_explorer_e2e', tls: false },
  });
  expect(created.status()).toBe(201);
  await page.reload();
  await selectFixtureConnection(page, formatConnection);
  await page.getByRole('heading', { name: 'New Query', exact: true }).click();

  const format = page.getByRole('button', { name: 'Format', exact: true });
  const readDraft = () => page.evaluate(() => {
    const { state } = JSON.parse(localStorage.getItem('data-explorer-storage') ?? '{"state":{}}');
    return state.tabs?.find((tab: { id: string }) => tab.id === state.activeTabId)?.metadata?.sql;
  });
  const broken = 'select   )';
  await replaceSql(page, broken);
  await expect.poll(readDraft).toBe(broken);
  await format.click();
  await expect(page.getByText('Could not format SQL. Your draft is unchanged.', { exact: true })).toBeVisible();
  await expect.poll(readDraft).toBe(broken);

  await replaceSql(page, 'select 7::int as value');
  await format.click();
  await expect.poll(readDraft).toBe('SELECT\n  7::int AS value');
});

test('real Query Results and DataGrid CSV exports keep numeric negatives distinct from signed text', async ({ page }) => {
  const token = await login(page, emails[1]);
  const csvConnection = `CSV fixture ${suffix}`;
  const csvTable = `de09_csv_${suffix}`;
  const created = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: { name: csvConnection, type: 'postgres', host: '127.0.0.1', port: 15432,
      username: 'e2e', password: 'e2e-local-only', database: 'data_explorer_e2e',
      allowQueryExecution: true, allowImportExport: true },
  });
  expect(created.status()).toBe(201);

  async function verifyCsv(download: Download) {
    try {
      const csv = await readFile(await download.path(), 'utf8');
      expect(csv).toBe("amount,label\r\n-42,'-42");
      await expect(parseCsv(new TextEncoder().encode(csv).buffer)).resolves.toEqual([
        { amount: -42, label: "'-42" },
      ]);
    } finally {
      await download.delete();
    }
  }

  try {
    await database.query(`CREATE TABLE "${csvTable}" (amount integer PRIMARY KEY, label text NOT NULL)`);
    await database.query(`INSERT INTO "${csvTable}" (amount, label) VALUES ($1, $2)`, [-42, '-42']);
    await page.reload();
    await selectFixtureConnection(page, csvConnection);
    await page.getByRole('heading', { name: 'New Query', exact: true }).click();
    await replaceSql(page, `SELECT amount, label FROM "${csvTable}"`);
    await page.getByRole('button', { name: 'Execute', exact: true }).click();
    const [resultCsv] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export current page', exact: true }).click(),
    ]);
    expect(resultCsv.suggestedFilename()).toMatch(/^query_result_\d+\.csv$/);
    await verifyCsv(resultCsv);

    await page.getByText(/^public$/i).first().click();
    await page.getByText(/^Tables$/i).first().click();
    await page.getByText(csvTable, { exact: true }).first().dblclick();
    await expect(page.getByRole('row', { name: /-42/ }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const [gridCsv] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'CSV', exact: true }).click(),
    ]);
    expect(gridCsv.suggestedFilename()).toBe(`${csvTable}_export.csv`);
    await verifyCsv(gridCsv);
  } finally {
    await database.query(`DROP TABLE IF EXISTS "${csvTable}"`);
  }
});

test('real PostgreSQL schema tree opens a table using the keyboard', async ({ page }) => {
  const token = await login(page, emails[1]);
  const name = `Keyboard schema fixture ${suffix}`;
  const connection = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: { name, type: 'postgres', host: '127.0.0.1', port: 15432,
      username: 'e2e', password: 'e2e-local-only', database: 'data_explorer_e2e', allowQueryExecution: true },
  });
  expect(connection.status()).toBe(201);
  await page.reload();
  await selectFixtureConnection(page, name);
  const tree = page.getByRole('tree', { name: 'Schema tree', exact: true });
  const schema = tree.getByRole('treeitem', { name: 'public', exact: true });
  await expect(schema).toHaveAttribute('tabindex', '0');
  await tabTo(page, schema);
  await page.keyboard.press('ArrowRight');
  const tables = tree.getByRole('treeitem', { name: 'Tables', exact: true });
  await expect(tables).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(tables).toBeFocused();
  await page.keyboard.press('ArrowRight');
  const targetTable = tree.getByRole('treeitem', { name: rowTable, exact: true });
  await expect(targetTable).toBeVisible();
  await page.keyboard.press('ArrowRight');
  const count = await tables.getByRole('group').getByRole('treeitem').count();
  for (let index = 0; index < count; index += 1) {
    if (await targetTable.evaluate(element => element === document.activeElement)) break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(targetTable).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: `Close ${rowTable}`, exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: /second/ }).first()).toBeVisible();
  await expect(targetTable).toBeFocused();
});

test('real Clear Results empties only the selected PostgreSQL query tab', async ({ page }) => {
  const token = await login(page, emails[1]);
  const name = `Clear Results fixture ${suffix}`;
  const connection = await page.request.post(`${api}/connections`, {
    headers: { Authorization: `Bearer ${token}`, 'x-requested-with': 'XMLHttpRequest' },
    data: { name, type: 'postgres', host: '127.0.0.1', port: 15432,
      username: 'e2e', password: 'e2e-local-only', database: 'data_explorer_e2e', allowQueryExecution: true },
  });
  expect(connection.status()).toBe(201);
  await page.reload();
  await selectFixtureConnection(page, name);

  const executions: string[] = [];
  page.on('request', (request) => {
    if (request.url() === `${api}/query` && request.method() === 'POST') {
      executions.push(request.postDataJSON().sql);
    }
  });
  const editor = page.locator('.monaco-editor .view-lines:visible');
  const result = page.locator('button[data-result-column="marker"][data-result-row="0"]:visible');
  const sqlA = "SELECT 'de11-tab-a' AS marker";
  const sqlB = "SELECT 'de11-tab-b' AS marker";
  async function run(sql: string, expected: string) {
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText(sql);
    const completed = page.waitForResponse(response => response.url() === `${api}/query`
      && response.request().method() === 'POST' && response.request().postDataJSON().sql === sql);
    await page.getByRole('button', { name: 'Execute', exact: true }).click();
    expect((await completed).status()).toBe(201);
    await expect(result).toHaveText(expected);
  }

  await page.keyboard.press('Control+KeyN');
  await run(sqlA, 'de11-tab-a');
  await page.keyboard.press('Control+KeyN');
  await run(sqlB, 'de11-tab-b');

  const tabA = page.getByText('Query 1', { exact: true });
  const tabB = page.getByText('Query 2', { exact: true });
  const clear = page.locator('[title="Clear results"]:visible');
  const empty = page.getByText('Run a query to see results', { exact: true });
  await tabA.click();
  await expect(result).toHaveText('de11-tab-a');
  await clear.click();
  await expect(empty).toBeVisible();
  await expect(result).toHaveCount(0);
  await expect(clear).toHaveCount(0);
  await expect(editor).toContainText('de11-tab-a');

  await tabB.click();
  await expect(result).toHaveText('de11-tab-b');
  await expect(editor).toContainText('de11-tab-b');
  await tabA.click();
  await expect(empty).toBeVisible();
  expect(executions).toEqual([sqlA, sqlB]);
});
