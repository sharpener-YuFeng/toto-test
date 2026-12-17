'use strict';

const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { chromium, webkit } = require('playwright');
const { expect } = require('@playwright/test');

test('Wiki UI opens offline, renders cached text literally and downloads attachment bytes', async (t) => {
  const engine = process.env.TOTO_TEST_BROWSER === 'webkit' ? webkit : chromium;
  const browser = await engine.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  const actions = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const cachedText = '<img src=x onerror=alert(1)> 資料庫測試';
  const responses = {
    'wiki.status': { configured: false, spaces: [], jobs: [] },
    'wiki.search': [{ id: '42', title: '檢索結果', version: 3 }],
    'wiki.read': { id: '42', title: '檢索結果', text: cachedText, links: [], shortLinks: [], version: 3, syncedAt: '2026-01-02T03:04:05Z' },
    'wiki.attachments': [{ id: 'att1', name: 'document.txt', version: 2, bytes: 4, cached: true, cachedBytes: 4 }],
    'wiki.downloadAttachment': { name: 'document.txt', base64: 'dGVzdA==', bytes: 4 },
  };
  await context.route('http://wiki-ui.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/knowledge.js') {
      return route.fulfill({
        contentType: 'text/javascript; charset=utf-8',
        body: await readFile(path.join(__dirname, '../../dashboard/public/knowledge.js'), 'utf8'),
      });
    }
    if (url.pathname === '/mount.js') {
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: `
        window.TotoModules.knowledge(document.querySelector('main'), async (action, input = {}) => {
          const response = await fetch('/api/knowledge', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input })
          });
          return response.json();
        });` });
    }
    if (url.pathname === '/api/knowledge') {
      const { action, input } = route.request().postDataJSON();
      actions.push({ action, input });
      assert.ok(Object.hasOwn(responses, action));
      return route.fulfill({ json: responses[action] });
    }
    assert.equal(url.pathname, '/');
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: { 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'" },
      body: '<!doctype html><meta charset="utf-8"><main></main><script src="/knowledge.js"></script><script src="/mount.js"></script>',
    });
  });
  await page.goto('http://wiki-ui.test/');
  await expect(page.getByRole('status')).toContainText('Wiki 尚未配置');
  await page.getByLabel('关键词').fill('数据库');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByRole('button', { name: '檢索結果' }).click();
  await expect(page.locator('pre')).toHaveText(cachedText);
  await expect(page.locator('pre img')).toHaveCount(0);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载本地副本' }).click();
  const file = await downloaded;
  assert.equal(file.suggestedFilename(), 'document.txt');
  assert.equal(await readFile(await file.path(), 'utf8'), 'test');
  assert.deepEqual(errors, []);
  assert.ok(actions.some(({ action, input }) => action === 'wiki.downloadAttachment' && input.id === 'att1'));
});
