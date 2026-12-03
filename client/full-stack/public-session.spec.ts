import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { waitForFixtureLoginSlot } from './support/fixture-login';

const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
const { PrismaClient }: typeof import('../../server/node_modules/@prisma/client') = serverRequire('@prisma/client');
const { PrismaPg }: typeof import('../../server/node_modules/@prisma/adapter-pg') = serverRequire('@prisma/adapter-pg');
const bcrypt: typeof import('../../server/node_modules/bcryptjs') = serverRequire('bcryptjs');
const { createE2eEnvironment } = serverRequire('./test/e2e-environment.cjs');
const env = createE2eEnvironment(process.env);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const api = 'http://127.0.0.1:3001/api';
const email = `public-session-${randomUUID()}@example.test`;
const password = 'PublicFixture!Passw0rd';

test.beforeAll(async () => {
  await prisma.user.create({ data: {
    email, password: await bcrypt.hash(password, 4), provider: 'local', role: 'user',
    language: 'en', isOnboarded: true, isEmailVerified: true, legalAcceptedAt: new Date(), securityAlerts: false,
  } });
});

test.afterAll(async () => {
  try {
    await prisma.user.deleteMany({ where: { email } });
  } finally {
    await prisma.$disconnect();
  }
});

async function loginCookieOnly(page: Page) {
  await waitForFixtureLoginSlot();
  const response = await page.request.post(`${api}/auth/login`, {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    data: { email, password },
  });
  expect(response.status()).toBe(200);
  expect((await page.context().cookies(api)).find(cookie => cookie.name === 'de_refresh')?.httpOnly).toBe(true);
  expect((await page.context().storageState()).origins).toEqual([]);
}

async function openAndRefresh(page: Page, path: string) {
  const refresh = page.waitForResponse(response => response.url() === `${api}/auth/refresh`
    && response.request().method() === 'POST');
  await page.goto(path);
  return refresh;
}

test('anonymous public startup stays readable and the private route requires a session', async ({ page }) => {
  const publicRefresh = await openAndRefresh(page, '/en/docs');
  expect(publicRefresh.request().postDataJSON()).toEqual({ optionalSession: true });
  expect(publicRefresh.status()).toBe(200);
  expect((await publicRefresh.json()).data).toEqual({});
  await expect(page.locator('.pe-doc-header-actions .pe-doc-workspace')).toHaveAttribute('href', '/login');

  const privateRefresh = await openAndRefresh(page, '/sql-explorer');
  expect(privateRefresh.request().postDataJSON()).toEqual({});
  expect(privateRefresh.status()).toBe(401);
  await expect(page).toHaveURL(/\/login$/);
});

test('a refresh cookie restores the public CTA and logout returns to guest startup', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginCookieOnly(page);
  const refresh = await openAndRefresh(page, '/en');
  expect(refresh.status()).toBe(200);
  expect((await refresh.json()).data.user.email).toBe(email);
  await expect(page.locator('#demo').getByRole('link', { name: 'Open workspace', exact: true })).toHaveAttribute('href', '/sql-explorer');

  await page.getByRole('button', { name: 'Toggle menu', exact: true }).click();
  const menu = page.getByRole('navigation', { name: 'Mobile navigation', exact: true });
  const logout = page.waitForResponse(response => response.url() === `${api}/auth/logout` && response.request().method() === 'POST');
  await menu.getByRole('button', { name: 'Logout', exact: true }).click();
  expect((await logout).status()).toBe(200);
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.context().cookies(api)).some(cookie => cookie.name === 'de_refresh')).toBe(false);
  expect(await prisma.user.findUnique({ where: { email }, select: { refreshTokenHash: true } })).toEqual({ refreshTokenHash: null });

  const afterLogout = await openAndRefresh(page, '/en/docs');
  expect(afterLogout.status()).toBe(200);
  expect((await afterLogout.json()).data).toEqual({});
  await expect(page.locator('.pe-doc-header-actions .pe-doc-workspace')).toHaveAttribute('href', '/login');
});

test('public startup cannot restore a cookie for an expired session', async ({ page }) => {
  await loginCookieOnly(page);
  await prisma.user.update({ where: { email }, data: { refreshTokenExpiry: new Date(0) } });

  const refresh = await openAndRefresh(page, '/en/docs');
  expect(refresh.request().postDataJSON()).toEqual({ optionalSession: true });
  expect(refresh.status()).toBe(401);
  await expect(page.locator('.pe-doc-header-actions .pe-doc-workspace')).toHaveAttribute('href', '/login');
  expect(await prisma.user.findUnique({
    where: { email },
    select: { refreshTokenHash: true, refreshTokenExpiry: true },
  })).toEqual({ refreshTokenHash: null, refreshTokenExpiry: null });
});
