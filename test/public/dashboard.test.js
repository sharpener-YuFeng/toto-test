'use strict';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { expect } = require('@playwright/test');

const assets = path.resolve(__dirname, '../../dashboard/public');
const contentTypes = { '/': 'text/html', '/app.js': 'text/javascript', '/style.css': 'text/css', '/toto.svg':'image/svg+xml' };
const targetOrigin = 'https://target.example';
const baseConfig = { project: 'Toto', environment: 'e2e', targetOrigin, allowWrites: true, integrations: {} };
const sample = (name, _revision) => ({ name, _revision, data: {}, steps: [{ type: 'api', path: '/demo' }] });
const gate = () => Promise.withResolvers();
let browser;

before(async () => {
  const engine = process.env.TOTO_TEST_BROWSER === 'webkit' ? webkit : chromium;
  browser = await engine.launch();
});
after(async () => { await browser?.close(); });

async function dashboard(t, responses, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.route('http://dashboard.test/**', async (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname;
    if (contentTypes[file]) {
      const body = await readFile(path.join(assets, file === '/' ? 'index.html' : file.slice(1)));
      await route.fulfill({ body, contentType: contentTypes[file], headers: {
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
      } });
      return;
    }
    const handler = responses[file.slice('/api/'.length)];
    if (!handler) throw new Error(`Unexpected request: ${file}`);
    const body = route.request().postDataJSON();
    const result = await handler(body);
    await route.fulfill({ status: result.status || 200, json: result.json });
  });
  await page.goto('http://dashboard.test/');
  await expect(page.locator('#connection-label')).toHaveText('服务已连接');
  return page;
}

test('dashboard saves a case against its loaded revision and preserves draft fields', async (t) => {
  const actions = [{ type: 'click', selector: 'button' }, { type: 'assertText', selector: 'h1', contains: 'Ready' }];
  let original = { name: '原用例', _revision: 4, description: '保留说明', data: { input: 9 },
    steps: [{ type: 'browser', path: '/demo', actions, adapterHint: { value: 42 } }] };
  const target = sample('重名用例', 17);
  const requests = [];
  const runResponse = gate();
  const runRequested = gate();
  let conflict = false;
  const page = await dashboard(t, {
    state: () => ({ json: { config: baseConfig, cases: [original, target], runs: [] } }),
    case: (spec) => {
      requests.push(spec);
      if (conflict) return { status: 409, json: { error: '版本冲突' } };
      original = { ...spec, _revision: 5 };
      return { json: { saved: true, case: original } };
    },
    run: (spec) => {
      runRequested.resolve(spec);
      return runResponse.promise;
    }
  });
  await page.locator('[data-nav="cases"]').click();
  await page.locator('#case-library').getByText('原用例', { exact: true }).click();
  await expect(page.locator('[data-field="actions"]')).toHaveValue(JSON.stringify(actions, null, 2));
  await page.locator('[data-field="path"]').fill('/changed');
  await page.getByRole('button', { name: '保存用例' }).click();
  await expect(page.locator('#notice')).toHaveText('已保存「原用例」。');
  assert.deepEqual(requests[0], { ...original, _revision: 4 });

  conflict = true;
  await page.locator('[data-field="path"]').fill('/draft');
  await page.getByRole('button', { name: '保存用例' }).click();
  await expect(page.locator('#case-error')).toContainText('重新载入');
  await expect(page.locator('[data-field="path"]')).toHaveValue('/draft');
  assert.equal(requests[1]._revision, 5);

  await page.locator('#case-name').fill('重名用例');
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: '保存用例' }).click();
  assert.equal(requests.length, 2);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '保存用例' }).click();
  await expect(page.locator('#case-error')).toContainText('版本冲突');
  assert.equal(requests[2]._revision, 17);

  await page.locator('#case-name').fill('另存用例');
  await page.getByRole('button', { name: '保存用例' }).click();
  await expect(page.locator('#case-error')).toContainText('版本冲突');
  assert.equal(Object.hasOwn(requests[3], '_revision'), false);

  await page.locator('button[name="run"]').click();
  const submitted = await runRequested.promise;
  assert.equal(Object.hasOwn(submitted, '_revision'), false);
  assert.equal(submitted.steps[0].path, '/draft');
  await page.locator('[data-nav="settings"]').click();
  runResponse.resolve({ json: { id: 'old-response' } });
  await expect(page.locator('#notice')).toHaveText('已提交「另存用例」执行。');
  await expect(page).toHaveURL(/#settings$/);
});

test('dashboard drops old Wiki responses and safely renders cached results offline', async (t) => {
  const old = gate();
  const receivedOld = gate();
  const requests = [];
  const page = await dashboard(t, {
    state: () => ({ json: { config: baseConfig, cases: [], runs: [] } }),
    wiki: (body) => {
      requests.push(body);
      if (requests.length === 1) {
        receivedOld.resolve();
        return old.promise;
      }
      return { json: { result: '<img src=x onerror=alert(1)>', action: body.action } };
    }
  }, { width: 360, height: 760 });
  await page.locator('[data-nav="settings"]').click();
  await page.locator('#integration-kind').selectOption('wiki-cache');
  const input = page.locator('#integration-input');
  await input.fill('旧查询');
  await page.locator('#integrate').click();
  await receivedOld.promise;
  await input.fill('其他查询');
  await input.fill('旧查询');
  await page.locator('#integrate').click();
  await expect(page.locator('#integration-output')).toContainText('<img src=x onerror=alert(1)>');
  assert.equal(await page.locator('#integration-output img').count(), 0);
  const lateResponse = page.waitForResponse((response) => response.url().endsWith('/api/wiki'));
  old.resolve({ json: { result: '过期结果' } });
  await (await lateResponse).finished();
  await expect(page.locator('#integration-output')).toContainText('<img src=x onerror=alert(1)>');

  await page.locator('#wiki-action').selectOption('checkLinks');
  await expect(input).toBeHidden();
  await page.getByRole('button', { name: '检查链接' }).click();
  await expect(page.locator('#integration-output')).toContainText('checkLinks');
  assert.deepEqual(requests, [{ action: 'search', input: '旧查询' }, { action: 'search', input: '旧查询' }, { action: 'checkLinks', input: '' }]);
  await page.locator('#wiki-action').selectOption('sync');
  await expect(page.locator('#integrate')).toBeDisabled();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('dashboard presents a saved write plan before dispatch and downloads the selected report', async (t) => {
  const order = [];
  let saved;
  const report = { id: 'run-1', name: '写入用例', status: 'passed', createdAt: '2026-12-16T01:00:00Z',
    steps: [{ name: '写入请求', status: 'passed', detail: '执行证据' }] };
  let runs = [];
  let planCount = 0;
  const page = await dashboard(t, {
    state: () => ({ json: { config: baseConfig, cases: saved ? [saved] : [], runs } }),
    case: (body) => {
      order.push('case');
      assert.equal(body._revision, saved?._revision);
      saved = { ...body, _revision: 1 };
      return { json: { saved: true, case: saved } };
    },
    plan: (body) => {
      order.push('plan');
      planCount += 1;
      assert.deepEqual(body, { name: saved.name, _revision: saved._revision });
      return { json: { id: `plan-${planCount}`, name: saved.name, revision: saved._revision, status: 'pending', targetOrigin } };
    },
    approve: ({ id, by, decision }) => {
      assert.equal(id, `plan-${planCount}`);
      assert.equal(by, 'local-user');
      order.push(decision);
      return { json: { id, status: decision === 'approve' ? 'approved' : 'rejected' } };
    },
    execute: (body) => {
      order.push('execute');
      assert.deepEqual(body, { id: 'plan-2' });
      runs = [report];
      return { json: { id: report.id } };
    }
  }, { width: 360, height: 760 });
  await page.locator('[data-nav="cases"]').click();
  await page.locator('#case-name').fill('写入用例');
  await page.locator('[data-field="path"]').fill('/demo');
  await page.locator('[data-field="method"]').fill('{{method}}');
  await page.locator('#case-data').fill('{"method":"PATCH"}');
  await page.locator('button[name="run"]').click();
  await expect(page.locator('#plan-case')).toHaveText('写入用例');
  await expect(page.locator('#plan-target')).toHaveText(targetOrigin);
  await expect(page.locator('#case-name')).toBeDisabled();
  assert.deepEqual(order, ['case', 'plan']);
  await page.getByRole('button', { name: '拒绝计划' }).click();
  await expect(page.locator('#notice')).toContainText('已拒绝');
  await expect(page.locator('#case-name')).toBeEnabled();
  await page.locator('button[name="run"]').click();
  await page.getByRole('button', { name: '批准并执行' }).click();
  await expect(page).toHaveURL(/#evidence\/run-1$/);
  await expect(page.getByText('执行证据', { exact: true })).toBeVisible();
  assert.deepEqual(order, ['case', 'plan', 'reject', 'case', 'plan', 'approve', 'execute']);
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载报告 JSON' }).click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), 'toto-report-run-1.json');
  assert.deepEqual(JSON.parse(await readFile(await download.path(), 'utf8')), report);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('dashboard confirms cancellation and releases the control only after refreshed status', async (t) => {
  const active = { id: 'active', name: '当前执行', createdAt: '2026-12-16T01:00:00Z', status: 'running' };
  const older = { id: 'older', name: '先前执行', createdAt: '2026-12-15T01:00:00Z', status: 'passed' };
  let runs = [active, older];
  const cancellations = [];
  const page = await dashboard(t, {
    state: () => ({ json: { config: baseConfig, cases: [], runs } }),
    cancel: (body) => {
      cancellations.push(body);
      return { json: { cancelled: true } };
    }
  });
  await page.locator('[data-nav="runs"]').click();
  const cancel = page.locator('#all-runs').getByRole('button', { name: '取消 当前执行 的执行' });
  page.once('dialog', (dialog) => dialog.dismiss());
  await cancel.click();
  assert.deepEqual(cancellations, []);
  page.once('dialog', (dialog) => dialog.accept());
  await cancel.click();
  await expect(page.locator('#notice')).toContainText('已提交取消请求');
  await expect(cancel).toBeDisabled();
  assert.deepEqual(cancellations, [{ id: 'active' }]);
  runs = [{ ...active, status: 'cancelled' }, older];
  await page.locator('#refresh').click();
  await expect(cancel).toHaveCount(0);
  await page.locator('#all-runs').getByRole('link', { name: '查看 先前执行 的执行证据' }).click();
  await expect(page.locator('#evidence-run')).toHaveValue('older');
  await page.locator('[data-nav="evidence"]').click();
  await expect(page.locator('#evidence-run')).toHaveValue('active');
});
