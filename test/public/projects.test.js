'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright');
const { start } = require('../../src/server');
const { loadSettings } = require('../../src/core/settings');
const { setTimeout: wait } = require('node:timers/promises');

async function app(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toto-projects-'));
  const listeners = [http.createServer(), http.createServer()];
  for (const listener of listeners) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
  }
  const [port, ui] = listeners.map((s) => String(s.address().port));
  await Promise.all(listeners.map((s) => new Promise((resolve) => s.close(resolve))));
  const settings = loadSettings({
    root,
    env: {
      TOTO_PORT: port,
      TOTO_UI_PORT: ui,
      TOTO_AI_API_KEY: 'fake-auth',
      TOTO_AI_ENDPOINT: 'https://example.test/ai',
      TOTO_AI_MODEL: 'fixture',
      ...extra,
    },
  });
  let service;
  t.after(async () => {
    await service?.close();
    fs.rmSync(root, { recursive: true });
  });
  service = await start(settings);
  const base = 'http://127.0.0.1:' + port;
  function client(id = 'default', rev = 1) {
    const headers = {
      'content-type': 'application/json',
      'x-toto-group': id,
      'x-toto-revision': String(rev),
      connection: 'close',
    };
    async function request(route, data, status = 200) {
      // The same port is rebound during recovery. Don't reuse a pre-restart socket.
      const response = await new Promise((resolve, reject) => {
        const req = http.request(base + '/api/' + route, {
          headers, agent: false, method: data ? 'POST' : 'GET',
          // A credential update can read, seal and reopen DPAPI data in separate processes.
          signal: AbortSignal.timeout(data?.action === 'credentials' ? 150000 : 15000),
        }, resolve);
        req.on('error', reject);
        req.end(JSON.stringify(data));
      });
      let text = '';
      response.setEncoding('utf8');
      for await (const chunk of response) text += chunk;
      const value = JSON.parse(text);
      assert.equal(response.statusCode, status, text.slice(0, 240));
      return value;
    }
    const call = (route, action, input = {}, status) => request(route, { action, input }, status);
    return { request, call, state: () => request('state') };
  }
  return {
    client,
    base,
    async restart() {
      await service.close();
      service = await start(settings);
    },
  };
}

test('local Wiki → two AI stages → saved draft → batch → evidence and original rule after restart', async (t) => {
  const requests = [];
  const fixture = http.createServer(async (req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/wiki/rest/api/content/42?')) {
      return res.end(
        JSON.stringify({
          id: '42',
          type: 'page',
          title: 'Product',
          version: { number: 7 },
          body: { storage: { value: '<p>GET /demo/api returns Toto</p>' } },
        }),
      );
    }
    if (req.url !== '/chat/completions') {
      res.writeHead(404);
      return res.end();
    }
    let text = '';
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    const evidence = JSON.parse(body.messages[1].content);
    const content = evidence.design
      ? {
          name: 'AI smoke',
          steps: [{ type: 'api', path: '/demo/api', expectStatus: 200, contains: 'Toto' }],
        }
      : {
          title: 'Product',
          scenarios: [{ name: 'query', sourceId: 'wiki:42', quote: 'GET /demo/api', expected: 'Toto' }],
        };
    res.end(
      JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] }),
    );
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => fixture.close());
  const mock = 'http://127.0.0.1:' + fixture.address().port;
  const { client, restart } = await app(t, {
    TOTO_AI_ENDPOINT: mock + '/chat/completions',
    TOTO_WIKI_BASE_URL: mock + '/wiki',
  });
  const { call, state } = client();
  await call('knowledge', 'wiki.sync', { pageId: '42' });
  const flow = await call('review', 'start', { kind: 'ai-test', mode: 'ai', wikiIds: ['42'] });
  const id = flow.workflow.id;
  let detail;
  for (let n = 0; n < 100; n++) {
    detail = await call('review', 'get', { id });
    if (['completed', 'failed'].includes(detail.workflow.status)) break;
    await wait(50);
  }
  assert.equal(detail.workflow.status, 'completed', detail.workflow.error);
  assert.equal(detail.artifacts.verify.ready, true);
  assert.equal((await state()).runs.length, 0);
  const { case: saved } = await call('review', 'saveCase', { id });
  const spec = { title: 'Wiki validation', cases: [{ name: saved.name, revision: saved._revision }] };
  const preview = await call('batch', 'prepare', spec);
  const job = await call('batch', 'create', { ...spec, previewDigest: preview.digest });
  await call('batch', 'start', { id: job.id });
  let result;
  for (let n = 0; n < 80; n++) {
    result = await call('batch', 'get', { id: job.id });
    if (result.sealId) break;
    await wait(50);
  }
  assert.ok(result.sealId);
  await restart();
  const quality = await call('batch', 'recalculate', { id: result.sealId });
  assert.equal(quality.passed, true);
  assert.equal(quality.totals.casesPassed, 1);
  assert.equal(requests.length, 3);
});

test(
  'Windows project credentials stay sealed across restart and cannot follow site changes',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { client, restart } = await app(t);
    const config = { project: 'Keys', environment: 'sandbox', jiraBase: 'https://example.test' };
    const { id } = await client().call('projects', 'create', config);
    const secret = 'demo-jira-credential';
    const result = await client(id).call('projects', 'credentials', {
      id,
      revision: 1,
      credentials: { TOTO_JIRA_TOKEN: secret },
    });
    assert.equal(result.revision, 2);
    await restart();
    const current = client(id, 2);
    assert.ok(!JSON.stringify(await current.state()).includes(secret));
    assert.ok(!JSON.stringify(await current.call('logs', 'search')).includes(secret));
    await current.call(
      'projects',
      'update',
      { ...config, id, revision: 2, jiraBase: 'https://other.example.test' },
      400,
    );
    assert.equal((await current.call('projects', 'config')).jiraBase, config.jiraBase);
  },
);

test('project boundaries persist across two clients, reconfiguration, restart and stale writes', async (t) => {
  const { client, restart } = await app(t);
  const home = client();
  const config = { project: 'Isolated', environment: 'sandbox' };
  const { id } = await home.call('projects', 'create', config);
  const child = client(id);
  await home.call('projects', 'create', config, 409);
  await home.call('projects', 'create', { ...config, project: 'unsafe', allowWrites: true }, 400);
  await home.call(
    'projects',
    'create',
    { ...config, project: 'unsafe', targetUrl: 'https://example.test/?token=x' },
    400,
  );
  await client('nonexistent').request('state', undefined, 404);
  assert.equal((await home.state()).config.integrations.ai.configured, true);
  assert.equal((await child.state()).config.integrations.ai.configured, false);
  const spec = { name: 'isolated test', steps: [{ type: 'api', path: '/demo/api' }] };
  await child.request('case', spec);
  const other = { ...spec, name: 'another' };
  await child.request('catalog', { cases: [other, spec] }, 409);
  assert.equal((await home.request('catalog', { cases: [{ ...other, _revision: 99 }] })).imported, 1);
  assert.equal((await home.state()).cases.at(-1)._revision, 1);
  assert.equal((await home.state()).cases.length, 3);
  assert.equal((await child.state()).cases.length, 3);
  const updated = await child.call('projects', 'update', { ...config, id, revision: 1, environment: 'new' });
  assert.equal(updated.revision, 2);
  await child.request('run', spec, 409);
  const current = client(id, 2);
  const { cases } = await current.state();
  const plan = {
    title: 'full demo',
    cases: cases.map(({ name, _revision }) => ({ name, revision: _revision })),
    concurrency: 1,
    budget: 3,
  };
  const { digest } = await current.call('batch', 'prepare', plan);
  const job = await current.call('batch', 'create', { ...plan, previewDigest: digest });
  await current.call('batch', 'start', { id: job.id });
  for (let n = 0; n < 150; n++) {
    if ((await current.call('batch', 'get', { id: job.id })).sealId) break;
    await wait(100);
  }
  const done = await current.call('batch', 'get', { id: job.id });
  assert.ok(done.sealId);
  assert.equal((await current.call('batch', 'verifySeal', { id: done.sealId })).valid, true);
  await current.call('batch', 'recalculate', { id: done.sealId });
  assert.equal((await current.state()).runs.filter((r) => r.status === 'passed').length, 3);
  const check = await current.request('storage');
  assert.equal(check.seals, 4);
  assert.deepEqual(check.invalidSeals, []);
  assert.equal((await home.request('inventory')).seals, 0);
  assert.equal((await home.state()).runs.length, 0);
  assert.deepEqual(await home.call('batch', 'list'), []);
  await restart();
  assert.equal((await current.state()).config.environment, 'new');
  assert.equal((await current.state()).cases.length, 3);
  assert.equal((await current.call('batch', 'get', { id: job.id })).sealId, done.sealId);
  const history = await current.call('logs', 'search', { query: 'batch.dispatch' });
  assert.equal(history.length, 3);
  assert.equal((await home.call('logs', 'search', { query: 'batch.dispatch' })).length, 0);
});

test('real dashboard loads every workspace, switches groups and keeps the original tab independent', async (t) => {
  const { base } = await app(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + r.url());
  });
  page.setDefaultTimeout(10000);
  await page.goto(base);
  await page.click('[data-nav=projects]');
  await page.fill('input[name=project]', 'Sample');
  await page.fill('input[name=environment]', 'QA');
  page.once('dialog', (d) => d.accept());
  await page.click('#module-host button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#project-label').textContent === 'Sample');
  const other = await browser.newPage();
  await other.goto(base);
  await other.waitForFunction(() => document.querySelector('#project-label').textContent === 'Demo Project');
  for (const route of ['batch', 'knowledge', 'review', 'logs', 'projects']) {
    await page.click('[data-nav=' + route + ']');
    await page.waitForFunction(() => document.querySelector('#module-host button'));
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#module-host .problem:visible').count(), 0, route);
    await page.setViewportSize({ width: 390, height: 840 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      route + ' mobile overflow',
    );
    await page.setViewportSize({ width: 1366, height: 900 });
  }
  assert.deepEqual(errors, []);
});
