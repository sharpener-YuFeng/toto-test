'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { chromium, webkit } = require('playwright');
const { expect } = require('@playwright/test');
const { start } = require('../../src/server');
const { loadSettings } = require('../../src/core/settings');

async function listener(handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function freePort() {
  const server = await listener();
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('workbench approval, scoped dispatch, download and recalculation use the real local service', async t => {
  const traffic = [];
  const target = await listener((request, response) => {
    traffic.push([request.method, request.url]);
    response.end('ok');
  });
  let browser;
  let service;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'toto-batch-dashboard-'));
  t.after(async () => {
    await browser?.close();
    await service?.close();
    target.closeAllConnections();
    await new Promise(resolve => target.close(resolve));
    await fs.rm(root, { force: true, recursive: true });
  });
  const targetUrl = `http://127.0.0.1:${target.address().port}`;
  const settings = loadSettings({ root, env: {
    TOTO_PORT: String(await freePort()), TOTO_UI_PORT: String(await freePort()),
    TOTO_ALLOW_WRITES: 'true', TOTO_TARGET_URL: targetUrl,
  } });
  service = await start(settings);
  const backend = `http://127.0.0.1:${settings.port}`;
  const post = (route, input) => fetch(`${backend}/api/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const spec = { name: '页面审批 <写入>', steps: [{ type: 'api', method: 'POST', path: '/batch-fixture' }] };
  assert.equal((await post('case', spec)).status, 200);
  browser = await (process.env.TOTO_TEST_BROWSER === 'webkit' ? webkit : chromium).launch();
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${settings.uiPort}/`);
  await page.locator('[data-nav="batch"]').click();
  await page.getByLabel('批次名称').fill('页面验收批次');
  await page.getByRole('checkbox', { name: /页面审批 <写入>/ }).check();
  await page.getByRole('button', { name: '预检', exact: true }).click();
  await expect(page.getByText('须单独审批写入', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '确认并创建批次' }).click();
  await expect(page.getByRole('button', { name: '启动', exact: true })).toBeVisible();
  const storedPlans = await (await fetch(`${backend}/api/plans`)).json();
  const plan = storedPlans.find(item => item.name === spec.name);
  assert.ok(plan);
  assert.equal((await post('approve', { id: plan.id, by: 'outside', decision: 'approve' })).status, 409);
  assert.equal((await post('execute', { id: plan.id })).status, 409);
  assert.deepEqual(traffic, []);
  await page.getByLabel('写入审批人').fill('dashboard-tester');
  await page.locator('summary').filter({ hasText: spec.name }).click();
  await page.getByRole('button', { name: '批准写入' }).click();
  await expect(page.locator('summary').filter({ hasText: spec.name })).toContainText('审批已批准');
  assert.deepEqual(traffic, []);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await page.getByRole('button', { name: '查看封存证据' }).click();
  await expect(page.getByText(/SHA-256 校验通过/)).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name: '下载封存 JSON' }).click(),
  ]);
  const receipt = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
  assert.equal(receipt.manifest.items[0].status, 'passed');
  assert.equal(receipt.manifest.items[0].attempts[0].report.steps[0].detail, 'HTTP 200');
  await page.getByRole('button', { name: '重算质量门', exact: true }).click();
  await expect(page.getByText(/质量门通过/)).toBeVisible();
  assert.deepEqual(traffic, [['POST', '/batch-fixture']]);
  assert.deepEqual(errors, []);
});
