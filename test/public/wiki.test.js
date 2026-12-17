'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createWiki } = require('../../src/core/wiki');
const { loadSettings } = require('../../src/core/settings');

async function fixture(t, servePage) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toto-wiki-'));
  const file = path.join(root, 'wiki.db');
  const db = new DatabaseSync(file);
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    servePage(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const options = { root, env: { TOTO_WIKI_BASE_URL: endpoint + '/wiki', TOTO_WIKI_TOKEN: 'test-private-token' } };
  return { db, file, options, requests, wiki: createWiki(db, loadSettings(options)) };
}

function respond(response, id, version, title, value) {
  response.end(JSON.stringify({ id, type: 'page', title, version: { number: version }, body: { storage: { value } } }));
}

test('selected Wiki pages persist in SQLite with an offline index and same-site page link checks', async (t) => {
  const { db, file, options, requests, wiki } = await fixture(t, (request, response) => {
    if (request.url.startsWith('/wiki/rest/api/content/99?')) {
      return respond(response, '99', 1, 'Second page', '<p>Link target</p>');
    }
    return respond(response, '42', 3, 'ＡＢＣ test-private-token', [
      '<p>繁體正文 &amp; &#x6587; test-privat&#101;-token</p>',
      '<a title="ignore > symbol" href="/wiki/pages/viewpage.action?pageId=99&amp;comment=fixture">local link</a>',
      '<a href="/wiki/spaces/DOC/pages/99/heading">duplicate</a>',
      '<a href="https://example.test/wiki/pages/viewpage.action?pageId=88">external link</a>',
      '<ac:link><ri:page ri:content-id="43" /></ac:link>',
      '<ac:plain-text-body><![CDATA[Example <a href="/wiki/pages/44">literal</a>]]></ac:plain-text-body>',
      '<!-- <a href="/wiki/pages/viewpage.action?pageId=123">hidden</a> -->',
      '<script>hidden-script</script>',
    ].join(''));
  });
  assert.deepEqual(wiki.search('missing'), []);
  assert.throws(() => wiki.read('42'), { code: 'WIKI_PAGE_NOT_FOUND' });
  await assert.rejects(wiki.sync('../42'), { code: 'INVALID_INTEGRATION_INPUT' });
  assert.deepEqual(requests, []);
  const page = await wiki.sync(42);
  assert.equal(page.title, 'ＡＢＣ [REDACTED]');
  assert.equal(page.version, 3);
  assert.match(page.text, /繁體正文 & 文 \[REDACTED\]/);
  assert.match(page.text, /Example <a href="\/wiki\/pages\/44">literal<\/a>/);
  assert.doesNotMatch(page.text, /hidden|viewpage\.action/);
  assert.deepEqual(page.links, ['99', '43']);
  assert.deepEqual(requests, [{
    method: 'GET', url: '/wiki/rest/api/content/42?expand=body.storage,version',
    authorization: 'Bearer test-private-token',
  }]);
  assert.equal(wiki.search('ABC')[0].id, '42');
  assert.equal(wiki.search('繁體正文')[0].id, '42');
  assert.equal(wiki.search('正文')[0].id, '42');
  assert.deepEqual(wiki.search('" OR no-match'), []);
  db.exec("INSERT INTO wiki_search(wiki_search) VALUES ('delete-all')");
  assert.deepEqual(wiki.search('繁體正文'), []);
  assert.deepEqual(wiki.reindex(), { indexed: 1 });
  assert.equal(wiki.search('繁體正文')[0].id, '42');
  assert.deepEqual(wiki.checkLinks(), {
    checked: 2, issues: [{ pageId: '42', targetId: '99', reason: 'NOT_CACHED' },
      { pageId: '42', targetId: '43', reason: 'NOT_CACHED' }],
  });
  const persisted = new DatabaseSync(file);
  try {
    const offline = createWiki(persisted, loadSettings({ ...options, env: {} }));
    assert.deepEqual(offline.read(42), page);
    assert.equal(offline.search('正文')[0].title, page.title);
    assert.equal(offline.checkLinks().issues.length, 2);
  } finally {
    persisted.close();
  }
  assert.equal(requests.length, 1);
  await wiki.sync('99');
  assert.deepEqual(wiki.checkLinks().issues, [{ pageId: '42', targetId: '43', reason: 'NOT_CACHED' }]);
  const alternate = new DatabaseSync(file);
  try {
    const separate = createWiki(alternate, loadSettings({ ...options, env: {
      TOTO_WIKI_BASE_URL: `${options.env.TOTO_WIKI_BASE_URL}/other`,
    } }));
    assert.throws(() => separate.read(42), { code: 'WIKI_PAGE_NOT_FOUND' });
    assert.deepEqual(separate.search('正文'), []);
  } finally {
    alternate.close();
  }
  assert.equal(requests.length, 2);
  assert.equal(fs.readFileSync(file).includes(Buffer.from('test-private-token')), false);
  assert.equal(fs.readFileSync(file).includes(Buffer.from('test-privat&#101;-token')), false);
});

test('failed and out-of-order Wiki syncs preserve the newest cached page and index', async (t) => {
  let arrival;
  const slowRequest = new Promise((resolve) => { arrival = resolve; });
  let pending;
  let activity = 0;
  const { wiki } = await fixture(t, (request, response) => {
    activity++;
    if (activity === 1) {
      pending = response;
      arrival();
    } else if (activity === 2) {
      respond(response, '23', 2, 'New version', '<p>New searchable content</p>');
    } else if (activity === 3) {
      respond(response, '99', 3, 'Unrelated', '<p>Unrelated page</p>');
    } else if (activity === 4) {
      response.writeHead(404).end('test-private-token');
    } else {
      respond(response, '23', 3, 'Latest', '<p>Another searchable version</p>');
    }
  });
  const older = wiki.sync('23');
  await slowRequest;
  const newer = await wiki.sync('23');
  respond(pending, '23', 1, 'Old version', '<p>Old searchable content</p>');
  assert.deepEqual(await older, newer);
  assert.deepEqual(wiki.search('Old searchable'), []);
  await assert.rejects(wiki.sync('23'), { code: 'INTEGRATION_RESPONSE_INVALID' });
  await assert.rejects(wiki.sync('23'), (error) =>
    error.code === 'INTEGRATION_HTTP_ERROR' && error.status === 404 && !error.message.includes('test-private-token'));
  assert.deepEqual(wiki.read('23'), newer);
  assert.equal(wiki.search('New searchable')[0].id, '23');
  assert.equal((await wiki.sync('23')).version, 3);
  assert.deepEqual(wiki.search('New searchable'), []);
  assert.equal(wiki.search('Another searchable')[0].id, '23');
});
