'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createWiki } = require('../../src/core/wiki');
const { createKnowledge } = require('../../src/core/knowledge');

async function fixture(t, responder) {
  const db = new DatabaseSync(':memory:');
  const requests = [];
  const audit = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid');
    const call = { url, authorization: request.headers.authorization, method: request.method };
    requests.push(call);
    responder(call, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = {
    integrations: { wiki: { baseUrl: `http://127.0.0.1:${server.address().port}/wiki/`, configured: true, token: 'mock-private-token' } },
    integrationTimeoutMs: 2000,
    redact: (text) => text.replaceAll('mock-private-token', '[REDACTED]'),
  };
  const wiki = createWiki(db, settings);
  const create = (override = settings) => createKnowledge({
    db, settings: override, wiki: override === settings ? wiki : createWiki(db, override),
    audit: (action, detail) => audit.push({ action, detail }),
  });
  const knowledge = create();
  t.after(async () => {
    await knowledge.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    db.close();
  });
  return { db, requests, audit, knowledge, create, settings, wiki };
}

function json(response, value) {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

function page(response, id, version, markup = '<p>資料庫測試與設定</p>') {
  json(response, { id, title: `頁面 ${id}`, version: { number: version }, body: { storage: { value: markup } } });
}

function listing(response, start, items, next) {
  json(response, { start, limit: 50, size: items.length, results: items, _links: next ? { next } : {} });
}

const summary = (id, version = 1, ancestors = []) => ({ id, version: { number: version }, ancestors });

async function settled(knowledge, id) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { jobs } = await knowledge.call('wiki.status');
    const job = jobs.find((entry) => entry.id === id);
    if (job?.status !== 'running' && !knowledge.busy()) return job;
    await delay(10);
  }
  assert.fail('Wiki space sync did not settle');
}

test('space sync paginates, checkpoints failed pages, reuses versions, and publishes successful membership', async (t) => {
  let changed = false;
  let bodyBlocked = true;
  const { knowledge, requests, audit } = await fixture(t, ({ url }, response) => {
    if (url.pathname === '/wiki/rest/api/content') {
      const start = Number(url.searchParams.get('start'));
      return start === 0
        ? listing(response, start, [summary('11', Number(changed) + 1), summary('12', 1, [{ id: '11' }])],
          '/rest/api/content?start=2&limit=50')
        : listing(response, start, changed ? [] : [summary('13')]);
    }
    const id = url.pathname.split('/').pop();
    if (id === '12' && bodyBlocked) return response.writeHead(503).end('mock-private-token');
    return page(response, id, id === '11' && changed ? 2 : 1);
  });

  const first = await knowledge.call('wiki.start', { space: 'DOCS', mode: 'full', includeAttachments: false });
  assert.equal(first.status, 'running');
  await assert.rejects(knowledge.call('wiki.start', { space: 'DOCS' }), { status: 400 });
  const paused = await settled(knowledge, first.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.phase, 'content');
  assert.equal(paused.processed, 1);
  assert.equal(paused.total, 3);
  assert.equal(paused.failedPage, '12');
  assert.match(paused.error, /503/);
  assert.equal((await knowledge.call('wiki.pages', { space: 'DOCS' })).total, 0);

  bodyBlocked = false;
  await knowledge.call('wiki.resume', { id: first.id });
  const finished = await settled(knowledge, first.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.processed, 3);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/content')).length, 2);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/11')).length, 1);
  const directory = await knowledge.call('wiki.pages', { space: 'DOCS' });
  assert.equal(directory.items.find((item) => item.id === '12').parentId, '11');
  assert.equal((await knowledge.call('wiki.search', { query: '数据库测试' })).length, 3);
  assert.equal((await knowledge.call('wiki.search', { query: '設定' })).length, 3);

  changed = true;
  const second = await knowledge.call('wiki.start', { space: 'DOCS', includeAttachments: false });
  const incremental = await settled(knowledge, second.id);
  assert.equal(incremental.fetched, 1);
  assert.equal(incremental.processed, 2);
  assert.equal((await knowledge.call('wiki.pages', { space: 'DOCS' })).total, 2);
  assert.equal((await knowledge.call('wiki.read', { pageId: '13' })).version, 1);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/12')).length, 2);
  assert.ok(requests.every(({ authorization, method }) => authorization === 'Bearer mock-private-token' && method === 'GET'));
  assert.ok(audit.some(({ action, detail }) => action === 'wiki.space.finished' && detail.status === 'paused'));
  assert.doesNotMatch(JSON.stringify(audit), /mock-private-token/);
});

test('space sync restarts a partial inventory and resumes after graceful shutdown without losing its job', async (t) => {
  let block = true;
  let notify;
  const blocked = new Promise((resolve) => { notify = resolve; });
  const { knowledge, create, requests } = await fixture(t, ({ url }, response) => {
    if (!url.pathname.endsWith('/content')) return page(response, '22', 1);
    if (Number(url.searchParams.get('start')) === 0) {
      return listing(response, 0, [summary('22')], block ? '?start=1' : null);
    }
    notify();
  });
  const started = await knowledge.call('wiki.start', { space: 'RESTART', includeAttachments: false });
  await blocked;
  await knowledge.close();
  assert.equal(knowledge.busy(), false);
  const restarted = create();
  t.after(() => restarted.close());
  block = false;
  const paused = (await restarted.call('wiki.status')).jobs[0];
  assert.equal(paused.status, 'paused');
  assert.equal(paused.phase, 'inventory');
  await restarted.call('wiki.resume', { id: started.id });
  assert.equal((await settled(restarted, started.id)).status, 'completed');
  assert.deepEqual(requests.filter((entry) => entry.url.pathname.endsWith('/content'))
    .map(({ url }) => url.searchParams.get('start')), ['0', '1', '0']);
});

test('attachments cache verified bytes, clear locally, reject remote URLs and enforce byte limits', async (t) => {
  let attachmentMode = 'valid';
  const { db, knowledge, requests, create, settings } = await fixture(t, ({ url }, response) => {
    if (url.pathname.endsWith('/child/attachment')) {
      const start = Number(url.searchParams.get('start'));
      const descriptor = (id, download, size) => ({
        id, title: `報告 ${id}.txt`, type: 'attachment', version: { number: 1 },
        _links: { download }, extensions: { fileSize: size },
      });
      if (attachmentMode === 'unsafe') {
        return listing(response, start, [descriptor('att1', 'http://outside.invalid/download/attachments/5/a', 4)]);
      }
      if (start === 0) return listing(response, 0, [descriptor('att1', '/download/attachments/5/a', 4)], '?start=1');
      return listing(response, 1, [
        descriptor('att2', '/download/attachments/5/b', 5 * 1024 * 1024 + 1),
        descriptor('att3', '/download/attachments/5/c', 8),
        descriptor('att4', '/download/attachments/5/d', null),
        descriptor('att5', '/download/attachments/5/e', 8),
      ]);
    }
    if (url.pathname.endsWith('/content/5')) return page(response, '5', 1);
    if (url.pathname.endsWith('/d')) {
      response.write(Buffer.alloc(5 * 1024 * 1024));
      return response.end('extra');
    }
    if (url.pathname.endsWith('/e')) return response.writeHead(302, { location: 'http://outside.invalid/data' }).end();
    return response.end('test');
  });
  const input = { pageId: '5' };
  await knowledge.call('wiki.sync', input);
  assert.equal((await knowledge.call('wiki.syncAttachments', input)).length, 5);
  const download = (id) => knowledge.call('wiki.downloadAttachment', { ...input, id });
  const result = await download('att1');
  assert.equal(Buffer.from(result.base64, 'base64').toString(), 'test');
  assert.equal(result.bytes, 4);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(await download('att1'), result);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/a')).length, 1);
  await assert.rejects(download('att2'), /5 MiB/);
  await assert.rejects(download('att3'), /实收字节数/);
  await assert.rejects(download('att4'), /5 MiB/);
  await assert.rejects(download('att5'), /无法连接/);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/b')).length, 0);

  const offline = create({ ...settings, integrations: { wiki: { baseUrl: '', configured: false } } });
  t.after(() => offline.close());
  assert.deepEqual(await offline.call('wiki.downloadAttachment', { ...input, id: 'att1' }), result);
  attachmentMode = 'unsafe';
  await assert.rejects(knowledge.call('wiki.syncAttachments', input), /站点范围/);
  assert.equal((await knowledge.call('wiki.attachments', input)).find(({ id }) => id === 'att1').cached, true);
  db.prepare('UPDATE wiki_attachments SET content=? WHERE id=?').run(Buffer.from('oops'),'att1');
  await assert.rejects(download('att1'), /校验失败/);
  assert.deepEqual(await knowledge.call('wiki.removeAttachment', { ...input, id: 'att1' }), { removed: true });
  assert.equal((await knowledge.call('wiki.attachments', input)).every((entry) => !entry.cached), true);
});

test('short links use same-site redirects and update cache-only link checks', async (t) => {
  const { knowledge, requests } = await fixture(t, ({ url }, response) => {
    if (url.pathname.endsWith('/content/1')) {
      return page(response, '1', 1, '<a href="/wiki/x/abC_2">本地短鏈</a><a href="/wiki/x/foreign">跨站</a>');
    }
    if (url.pathname.endsWith('/content/2')) return page(response, '2', 1, '<p>简体数据</p>');
    if (url.pathname.endsWith('/x/abC_2')) {
      return response.writeHead(302, { location: '/pages/viewpage.action?pageId=2' }).end();
    }
    if (url.pathname.endsWith('/x/foreign')) {
      return response.writeHead(302, { location: 'https://outside.invalid/pages/viewpage.action?pageId=2' }).end();
    }
    return response.writeHead(404).end();
  });
  await knowledge.call('wiki.sync', { pageId: '1' });
  assert.equal((await knowledge.call('wiki.checkLinks')).issues.length, 2);
  assert.deepEqual(await knowledge.call('wiki.resolveShortLink', { value: '/x/abC_2' }),
    { code: 'abC_2', pageId: '2', cached: false });
  assert.deepEqual(await knowledge.call('wiki.resolveShortLink', { value: 'abC_2' }),
    { code: 'abC_2', pageId: '2', cached: true });
  await assert.rejects(knowledge.call('wiki.resolveShortLink', { value: 'foreign' }), /站点范围/);
  await assert.rejects(knowledge.call('wiki.resolveShortLink', { value: 'https://outside.invalid/x/abC_2' }), /站点范围/);
  await knowledge.call('wiki.sync', { pageId: '2' });
  assert.equal((await knowledge.call('wiki.search', { query: '簡體數據' }))[0].id, '2');
  assert.deepEqual(await knowledge.call('wiki.checkLinks'), {
    checked: 2, issues: [{ pageId: '1', code: 'foreign', reason: 'SHORT_LINK_UNRESOLVED' }],
  });
  assert.equal(requests.length, 4);
});

test('a legacy offline cache gains simplified Chinese search on startup', async (t) => {
  const { db, wiki, settings, requests } = await fixture(t, () => assert.fail('Unexpected outbound request'));
  db.prepare('INSERT INTO wiki_pages VALUES (?,?,?,?,?,?,?,?)')
    .run(wiki.cacheSource(), '23', '繁體紀錄', '資料庫測試', 1, '2026-01-01', '[]', '繁體紀錄\n資料庫測試');
  db.exec('DELETE FROM wiki_index_versions');
  const upgraded = createWiki(db, settings);
  assert.equal(upgraded.search('数据库测试')[0].id, '23');
  assert.equal(upgraded.read('23').text, '資料庫測試');
  assert.deepEqual(requests, []);
});

test('space sync can cache attachment files and reports oversized files separately', async (t) => {
  const { knowledge, requests } = await fixture(t, ({ url }, response) => {
    if (url.pathname.endsWith('/content')) return listing(response, 0, [summary('5')]);
    if (url.pathname.endsWith('/content/5')) return page(response, '5', 1);
    if (url.pathname.endsWith('child/attachment')) {
      return listing(response, 0, [3, 5 * 1024 * 1024 + 1].map((size, index) => ({
        id: `att${index + 1}`, title: `file ${index + 1}`, version: { number: 2 },
        _links: { download: `/download/attachments/5/file${index + 1}` }, extensions: { fileSize: size },
      })));
    }
    return response.end('pdf');
  });
  const job = await knowledge.call('wiki.start', { space: 'FILES', cacheAttachments: true });
  const completed = await settled(knowledge, job.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attachmentsSkipped, 1);
  assert.deepEqual((await knowledge.call('wiki.attachments', { pageId: '5' })).map(({ cached }) => cached), [true, false]);
  assert.equal(requests.find(({ url }) => url.pathname.endsWith('/file1')).url.searchParams.get('version'), '2');
  assert.equal(requests.some(({ url }) => url.pathname.endsWith('/file2')), false);
});

test('an empty Wiki configuration opens the local status and applies the fixed action list', async (t) => {
  const { create, settings, requests } = await fixture(t, () => assert.fail('Unexpected outbound request'));
  const offline = create({ ...settings, integrations: { wiki: { baseUrl: '', configured: false } } });
  t.after(() => offline.close());
  assert.deepEqual(await offline.call('wiki.status'), { configured: false, spaces: [], jobs: [] });
  assert.deepEqual(await offline.call('wiki.search', { query: 'Wiki' }), []);
  await assert.rejects(offline.call('wiki.start', { space: 'DOCS' }), /配置 Wiki/);
  await assert.rejects(offline.call(['wiki.status']), { status: 400 });
  await assert.rejects(offline.call('toString'), { status: 400 });
  assert.deepEqual(requests, []);
});
