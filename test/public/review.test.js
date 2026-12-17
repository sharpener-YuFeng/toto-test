'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { expect } = require('@playwright/test');
const { createReview } = require('../../src/core/review');
const { createPlans } = require('../../src/core/plans');
const { createRunner } = require('../../src/core/runner');

async function server(t, handle) {
  const instance = http.createServer(handle);
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  t.after(() => new Promise(resolve => { instance.close(resolve); instance.closeAllConnections(); }));
  return 'http://127.0.0.1:' + instance.address().port;
}

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  const settings = { project: 'demo', environment: 'test', allowWrites: false, integrationTimeoutMs: 2000,
    redact: (value) => value.replaceAll('configured-secret-01234', '[redacted]'),
    integrations: { ai: {}, jira: {}, ...options.integrations } };
  const baseUrl = options.baseUrl ?? 'http://127.0.0.1:65530';
  const runner = createRunner({ db, baseUrl, allowWrites: false, redact: settings.redact });
  const validate = spec => JSON.stringify(spec);
  const plans = createPlans(db, settings, runner, baseUrl, validate, '');
  const events = [];
  const open = () => createReview({ db, settings, runner, plans, validate, wiki: options.wiki,
    audit: (action, detail) => events.push({ action, detail }) });
  let review = open();
  t.after(async () => { await review.close(); await runner.close(); db.close(); });
  return { db, runner, plans, events,
    call: (...args) => review.call(...args),
    close: () => review.close(), reopen: () => { review = open(); } };
}

async function wait(f, id, status) {
  const until = Date.now() + 5000;
  for (;;) {
    const result = await f.call('get', { id });
    if (result.workflow.status === status) return result;
    if (result.workflow.status === 'failed' || Date.now() >= until) {
      assert.equal(result.workflow.status, status, result.workflow.error || 'Timed out');
    }
    await delay(15);
  }
}

const start = (f, kind, input) => f.call('start', { kind, mode: 'manual', ...input }).workflow.id;
const docs = (title, text, version) => [{ title, text, version }];
const concern = {
  title: '金额规则缺少边界', category: 'ambiguous', severity: 'major', sourceId: 'document:1',
  quote: '输入任意金额。', reason: '金额没有上下限说明。', suggestion: '补充最小值及最大值。',
};

async function submit(f, id, stage, result, next) {
  await wait(f, id, 'waiting');
  f.call('submit', { id, stage, result });
  return wait(f, id, next);
}

test('document review binds evidence, preserves closure, rechecks revisions and exports severity scope', async t => {
  const cached = { title: '<script>doc</script>', text: '输入任意金额。', version: 3 };
  const f = fixture(t, { wiki: { read: () => ({ ...cached }) } });
  const id = start(f, 'document-review', { wikiIds: ['123'] });
  cached.version = 4;
  cached.text = '新版金额规则。';
  await wait(f, id, 'waiting');
  assert.throws(() => f.call('submit', { id, stage: 'findings', result: { findings: [concern] } }), /引文/);
  const first = await submit(f, id, 'findings', { findings: [{ ...concern, sourceId: 'wiki:123' }] }, 'completed');
  assert.equal(first.artifacts.report.sources[0].version, '3');
  const issue = first.artifacts.report.findings[0].issueId;
  const before = f.call('issueGet', { id: issue });
  f.call('issueFollow', { id: issue, revision: before.issue.revision, status: 'closed', actor: '王', reason: '原报告已处理' });
  assert.throws(() => f.call('issueFollow', { id: issue, revision: before.issue.revision, status: 'open', actor: '王', reason: '重复操作' }), /问题已更新/);
  const repeat = start(f, 'document-review', { documents: docs('再次观察', concern.quote, '4') });
  await submit(f, repeat, 'findings', { findings: [concern] }, 'completed');
  const closed = f.call('issueList', { status: 'closed' });
  assert.equal(closed.items[0].observations, 2);
  assert.equal(closed.items[0].contrary, 1);
  assert.equal(closed.items[0].status, 'closed');

  const revised = '允许输入 1 至 200 的金额。';
  const recheck = start(f, 'document-recheck', { parentId: id, documents: docs('修订文本', revised, '4') });
  await submit(f, recheck, 'recheck', { repairs: [{
    findingId: first.artifacts.report.findings[0].id, status: 'fixed', sourceId: 'document:1',
    quote: revised, reason: '修订版已给出金额的允许范围。',
  }] }, 'completed');
  const result = JSON.parse(f.call('export', { id, severities: ['major'] }).content);
  assert.equal(result.findings[0].repair.status, 'fixed');
  assert.equal(result.repairWorkflowId, recheck);
  assert.equal(f.call('issueGet', { id: issue }).issue.status, 'closed');
  assert.equal(JSON.parse(f.call('export', { id, severities: ['minor'] }).content).findings.length, 0);
  const html = f.call('export', { id, format: 'html' }).content;
  assert.match(html, /&lt;script&gt;doc&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.ok(f.events.some(item => item.action === 'review.issue.follow'));
});

test('workflow saves a verified read-only draft and uses version-bound approval and single dispatch', async t => {
  let reads = 0;
  const baseUrl = await server(t, (req, res) => {
    reads++;
    res.end('items loaded');
  });
  const f = fixture(t, { baseUrl });
  const id = start(f, 'ai-test', { documents: docs('查询接口', 'GET /items 返回商品清单。') });
  await submit(f, id, 'design', {
    title: '商品读取', scenarios: [{ name: '查看商品', sourceId: 'document:1', quote: 'GET /items', expected: '返回商品清单' }], gaps: [],
  }, 'waiting');
  assert.throws(() => f.call('submit', { id, stage: 'draft', result: {
    name: '商品读取', steps: [{ type: 'api', method: 'POST', path: '/items', expectStatus: 200 }],
  } }), /只读/);
  await submit(f, id, 'draft', { name: '商品读取', steps: [
    { type: 'api', path: '/items', expectStatus: 200, contains: 'items loaded' },
  ] }, 'completed');
  assert.equal(f.call('saveCase', { id }).case._revision, 1);
  assert.equal(f.call('saveCase', { id }).case._revision, 1);
  const plan = f.call('planCase', { id });
  assert.equal(f.call('planCase', { id }).id, plan.id);
  assert.throws(() => f.call('executeCase', { id, planId: plan.id }), /状态/);
  assert.equal(reads, 0);
  f.call('approveCase', { id, planId: plan.id, actor: '李', decision: 'approve' });
  const run = f.call('executeCase', { id, planId: plan.id });
  assert.throws(() => f.call('executeCase', { id, planId: plan.id }), /状态/);
  const once = Date.now() + 2000;
  while (f.runner.list().find(item => item.id === run.id).status !== 'passed' && Date.now() < once) await delay(15);
  assert.equal(f.runner.list().find(item => item.id === run.id).status, 'passed');
  assert.equal(reads, 1);
});

test('Jira queue freezes local source and analyzes bounded same-origin attachments, then supplements the report', async t => {
  const hits = [];
  let baseUrl;
  baseUrl = await server(t, (req, res) => {
    hits.push(req.url);
    if (req.url.startsWith('/rest/api/3/issue/')) {
      res.end(JSON.stringify({ key: 'DEMO-3', fields: { summary: '金额规则',
        description: { content: [{ type: 'paragraph', content: [{ type: 'text', text: '缺少边界。' }] }] },
        updated: '2026-12-17', attachment: [
          { id: '1', filename: 'requirements.txt', size: 60, mimeType: 'text/plain', content: baseUrl + '/rest/api/3/attachment/content/1' },
          { id: '2', filename: 'external.txt', content: 'http://127.0.0.1:1/secure/attachment/2/x.txt' },
          { id: '3', filename: 'sample.png', mimeType: 'image/png' },
        ] } }));
    } else res.end('输入任意金额。\nconfigured-secret-01234');
  });
  const f = fixture(t, { integrations: { jira: { configured: true, baseUrl, apiVersion: 3, token: 'configured-secret-01234' } } });
  const id = start(f, 'jira-review', { key: 'demo-3' });
  assert.equal(start(f, 'jira-review', { key: 'DEMO-3' }), id);
  let value = await wait(f, id, 'waiting');
  assert.deepEqual(value.artifacts.collect.attachments.map(item => item.status), ['analyzed', 'skipped', 'metadata']);
  assert.equal(hits.length, 2);
  assert.match(hits[1], /redirect=false/);
  assert.doesNotMatch(JSON.stringify(value), /configured-secret/);
  value = await submit(f, id, 'findings', { findings: [{ ...concern, sourceId: 'jira-attachment:1' }],
    questions: [{ question: '金额上限是多少？', reason: '需求未说明。' }] }, 'completed');
  assert.equal(value.artifacts.report.questions.length, 1);
  const supplement = start(f, 'jira-supplement', { parentId: id, documents: docs('补充资料', '最大值为 200。') });
  const extra = await submit(f, supplement, 'supplement', { findings: [],
    questions: [{ question: '是否含端点？', reason: '仍待确认。' }],
    answers: [{ questionNumber: 1, sourceId: 'document:1', quote: '最大值为 200。', conclusion: '上限是 200。' }],
  }, 'completed');
  assert.equal(extra.artifacts.report.answers[0].question, '金额上限是多少？');
  assert.equal(f.call('get', { id }).children[0].id, supplement);
  f.call('confirm', { id, actor: '王', reason: '需确认边界', decision: 'needs_information' });
  assert.equal(f.call('get', { id }).history[0].kind, 'report_decision');
});

test('automatic AI stages record protocol errors and resume from the uncommitted stage', async t => {
  let calls = 0;
  const endpoint = (await server(t, async (req, res) => {
    for await (const _chunk of req) { /* Read the provider request before returning a response. */ }
    calls++;
    const text = calls === 1 ? 'bad JSON' : JSON.stringify({ findings: [], questions: [] });
    res.end(JSON.stringify({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    ] }));
  })) + '/v1/responses';
  const f = fixture(t, { integrations: { ai: { configured: true, endpoint, model: 'fixture' } } });
  const id = f.call('start', { kind: 'document-review', documents: docs('需求', '检查当前版本。') }).workflow.id;
  await wait(f, id, 'failed');
  f.call('retry', { id });
  const result = await wait(f, id, 'completed');
  assert.equal(calls, 2);
  assert.ok(result.history.some(item => item.kind === 'failed' && item.detail.stage === 'findings'));
  assert.equal(result.artifacts.report.findings.length, 0);
  await f.close();
  f.reopen();
  assert.equal(f.call('get', { id }).workflow.status, 'completed');
});

test('Jira opt-in image transcription freezes original image without echoing its bytes in reports', async t => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c0AAAAASUVORK5CYII=', 'base64');
  const requests = [];
  let baseUrl;
  baseUrl = await server(t, async (req, res) => {
    if (req.url.startsWith('/rest/api/3/issue/')) {
      return res.end(JSON.stringify({ key: 'DEMO-4', fields: { summary: '截图',
        attachment: [{ id: '88', filename: 'notice.png', size: image.length, mimeType: 'image/png',
          content: baseUrl + '/secure/attachment/88/notice.png' }] } }));
    }
    if (req.url === '/secure/attachment/88/notice.png') return res.end(image);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(request);
    const readingImage = Array.isArray(request.input);
    const output = readingImage ? { transcription: '输入任意金额。' } : {
      findings: [{ ...concern, sourceId: 'jira-attachment:88' }], questions: [],
    };
    res.end(JSON.stringify({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(output) }] },
    ] }));
  });
  const f = fixture(t, { integrations: {
    jira: { configured: true, baseUrl, apiVersion: 3 },
    ai: { configured: true, endpoint: baseUrl + '/v1/responses', model: 'vision-fixture' },
  } });
  const id = f.call('start', { kind: 'jira-review', mode: 'ai', key: 'DEMO-4', includeImages: true }).workflow.id;
  const result = await wait(f, id, 'completed');
  assert.equal(result.artifacts.collect.attachments[0].original, true);
  assert.equal(result.artifacts.report.findings[0].sourceId, 'jira-attachment:88');
  assert.deepEqual(Buffer.from(f.call('attachment', { id, attachmentId: '88' }).content, 'base64'), image);
  assert.match(requests[0].input[0].content[1].image_url, /^data:image\/png;base64,/);
  assert.ok(!JSON.stringify(requests[1]).includes(image.toString('base64')));
  assert.ok(!JSON.stringify(result).includes(image.toString('base64')));
});

test('interrupted and cancelled work remains inspectable and resumes from the current stage', async t => {
  const f = fixture(t);
  const id = start(f, 'document-review', { documents: docs('保留证据', '正文已冻结。') });
  await wait(f, id, 'waiting');
  f.call('cancel', { id });
  assert.equal(f.call('get', { id }).workflow.status, 'cancelled');
  f.db.prepare("UPDATE review_workflows SET status='running' WHERE id=?").run(id);
  await f.close();
  f.reopen();
  assert.equal(f.call('get', { id }).workflow.status, 'interrupted');
  f.call('retry', { id });
  const resumed = await wait(f, id, 'waiting');
  assert.equal(resumed.workflow.stage, 'findings');
  assert.equal(resumed.input.sources[0].text, '正文已冻结。');
  assert.ok(resumed.history.some(entry => entry.kind === 'cancelled'));
  assert.throws(() => f.call('toString', {}), /未知工作流操作/);
});

test('workbench submits a manual review and downloads a real PDF without executing markup', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const engine = process.env.TOTO_TEST_BROWSER === 'webkit' ? webkit : chromium;
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  page.setDefaultTimeout(15000);
  let pageError;
  page.on('pageerror', error => { pageError = error; });
  const assets = path.resolve(__dirname, '../../dashboard/public');
  await page.route('http://workbench.test/**', async route => {
    const url = new URL(route.request().url());
    const name = url.pathname;
    const types = { '/': 'text/html', '/app.js': 'text/javascript', '/review.js': 'text/javascript', '/style.css': 'text/css', '/toto.svg':'image/svg+xml' };
    if (types[name]) {
      return route.fulfill({ contentType: types[name], body: await readFile(path.join(assets, name === '/' ? 'index.html' : name.slice(1))),
        headers: { 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'" } });
    }
    if (name === '/api/state') return route.fulfill({ json: {
      config: { project: 'demo', environment: 'test', integrations: {}, targetOrigin: 'http://fixture.test' }, runs: [], cases: [],
    } });
    if (name === '/api/review') {
      const { action, input } = route.request().postDataJSON();
      try { return await route.fulfill({ json: await f.call(action, input) }); }
      catch (error) { return route.fulfill({ status: 400, json: { error: error.message } }); }
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('http://workbench.test/');
  await page.getByRole('link', { name: '检查与问题台账' }).click();
  await expect(page.getByRole('heading', { name: '新建工作流' })).toBeVisible();
  await page.getByLabel('类型', { exact: true }).selectOption('document-review');
  await page.getByLabel('处理模式').selectOption('manual');
  await page.getByLabel('标题', { exact: true }).fill('<script>window.injected=true</script>');
  await page.getByLabel('正文', { exact: true }).fill(concern.quote);
  await page.getByRole('button', { name: '创建工作流' }).click();
  await page.getByLabel('阶段 JSON').fill(JSON.stringify({ findings: [concern] }));
  await page.getByRole('button', { name: '验证并进入下一阶段' }).click();
  await expect(page.getByRole('heading', { name: concern.title })).toBeVisible({ timeout: 15000 }).catch(async error => {
    t.diagnostic('工作流界面 ' + await page.locator('#module-host').innerText());
    t.diagnostic('工作流状态 ' + JSON.stringify(f.call('list')));
    throw error;
  });
  assert.equal(await page.evaluate(() => window.injected), undefined);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载报告' }).click();
  const file = await downloaded;
  assert.match(file.suggestedFilename(), /^toto-review-.*\.pdf$/);
  assert.equal((await readFile(await file.path())).subarray(0, 5).toString(), '%PDF-');
  await page.getByRole('button', { name: '查看台账问题' }).click();
  await expect(page.getByRole('heading', { name: concern.title, level: 2, exact: true })).toBeVisible({ timeout: 15000 });
  assert.equal(pageError, undefined);
});
