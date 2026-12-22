// Run against a local built center with an isolated admin and a log table.
import assert from 'node:assert/strict';
import {chromium, expect} from '@playwright/test';

const {LIGHTMONI_DOMAINS_URL: base, LIGHTMONI_DOMAINS_USER: name, LIGHTMONI_DOMAINS_PASSWORD: password} = process.env;
assert(base && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && name && password, 'Local QA center and account required');
const browser = await chromium.launch().catch(() => chromium.launch({channel: 'chrome'}));
try {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, locale: 'zh-CN'});
  const errors = [], assets = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/assets/')) assets.push(path);
  });
  await page.goto(base + '/overview');
  await page.fill('#name', name);
  await page.fill('#password', password);
  await page.click('button[type=submit]');
  await expect(page.locator('.lm-stats')).toBeVisible();
  await page.waitForLoadState('networkidle');
  const link = path => page.locator(`.lm-sidebar nav a[href="${path}"]`);
  const group = title => page.getByRole('button', {name: title, exact: true}).click();
  const heavy = /\/(?:monaco|SQLInput|MachineTerminalDialog|CodeEditor)-/;
  assert(!assets.some(path => heavy.test(path) || /\/(?:DashboardPage|OperationsPage|AssistantPage)-/.test(path)));
  const bytes = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter(item => item.name.includes('/assets/')).reduce((sum, item) => sum + item.encodedBodySize, 0));
  assert(bytes > 0 && bytes < 1_000_000, `Unexpected overview transfer: ${bytes} bytes`);
  console.log('Overview assets', assets.length, bytes);

  await page.evaluate(() => Object.defineProperty(navigator, 'connection', {
    configurable: true, value: {saveData: true},
  }));
  await link('/assistant').focus();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert(!assets.some(path => path.includes('/AssistantPage-')));
  await page.evaluate(() => { delete navigator.connection; });

  await group('运维工具');
  const operations = page.waitForRequest(/\/OperationsPage-[^/]+\.js$/);
  await link('/applications').focus();
  await operations;
  await link('/applications').click();
  await expect(page.getByRole('searchbox', {name: '搜索资源'})).toBeVisible();
  await page.waitForLoadState('networkidle');
  assert(!assets.some(path => heavy.test(path)));

  await group('系统设置');
  await link('/system/backups').click();
  await expect(page.locator('.lm-code-editor .monaco-editor').first()).toBeVisible();
  await group('监控分析');
  await link('/logs').click();
  await page.locator('.lm-log-mode-picker').click();
  await page.getByText('SQL', {exact: true}).last().click();
  await expect(page.locator('.lm-sql-editor .monaco-editor').first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  assert.deepEqual(errors, []);
  console.log('Keyboard preload and backup → SQL editor initialization passed');

  await page.route(/\/AdminPage-[^/]+\.js$/, route => route.fulfill({status: 404}));
  await link('/admin').click();
  await expect(page.getByRole('button', {name: '刷新页面'})).toBeVisible();
  await link('/overview').click();
  await expect(page.locator('.lm-stats')).toBeVisible();
  console.log('Navigation remains usable after a missing chunk');
} finally {
  await browser.close();
}
