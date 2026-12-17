'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadSettings, sealCredentials } = require('../../src/core/settings');
const { integrate } = require('../../src/core/integrations');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toto-settings-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, 'config'));
  return root;
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data));
}

test('invalid listener configuration fails before opening databases or ports', t => {
  const root = temporaryRoot(t);
  for (const env of [{TOTO_PORT:'4311'},{TOTO_HOST:'0.0.0.0'}]) {
    assert.throws(()=>loadSettings({root,env}),{code:'INVALID_CONFIGURATION'});
    assert.equal(fs.existsSync(path.join(root,'var')),false);
  }
});

test('nested plaintext credentials are rejected without printing their value', t => {
  const root = temporaryRoot(t);
  for (const field of ['token', 'access_token', 'toto_ai_api_key', 'username']) {
    writeJson(path.join(root, 'config', 'local.json'), { integrations: { ai: { [field]: 'fake-input' } } });
    assert.throws(() => loadSettings({ root, env: {} }), (error) =>
      error.code === 'INVALID_CONFIGURATION' && !error.message.includes('fake-input'));
  }
});

async function listen(t, handler) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk.toString();
    const recorded = { url: request.url, method: request.method, authorization: request.headers.authorization, body };
    requests.push(recorded);
    handler(recorded, response);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

test('offline settings are read-only and show no integration secrets', (t) => {
  const root = temporaryRoot(t);
  const settings = loadSettings({ root, env: {} });
  assert.equal(settings.dataDir, path.join(root, 'var'));
  assert.equal(settings.targetUrl, '');
  assert.deepEqual(settings.publicConfig, {
    host: '127.0.0.1',
    port: 4310,
    uiPort: 4311,
    project: 'Demo Project',
    environment: 'local',
    allowWrites: false,
    targetConfigured: false,
    integrations: {
      ai: { configured: false },
      jira: { configured: false },
      wiki: { configured: false },
    },
  });
});

test('uses CLI, process environment, .env, local configuration and default template in order', (t) => {
  const root = temporaryRoot(t);
  writeJson(path.join(root, 'config', 'default.json'), { project: 'Template', environment: 'template-env', uiPort: 5111 });
  writeJson(path.join(root, 'config', 'local.json'), { project: 'File', environment: 'file-env', dataDir: 'test-output' });
  fs.writeFileSync(path.join(root, '.env'), 'TOTO_PROJECT="Dot Env"\nTOTO_PORT=6110 # port\nTOTO_ALLOW_WRITES=true\n');
  const settings = loadSettings({
    root,
    env: { TOTO_PORT: '7110', TOTO_TARGET_URL: 'https://example.test/sandbox' },
    argv: ['--port=8110', '--no-allow-writes', '--other-flag'],
  });
  assert.equal(settings.port, 8110);
  assert.equal(settings.uiPort, 5111);
  assert.equal(settings.project, 'Dot Env');
  assert.equal(settings.environment, 'file-env');
  assert.equal(settings.dataDir, path.join(root, 'test-output'));
  assert.equal(settings.allowWrites, false);
  assert.equal(settings.targetUrl, 'https://example.test/sandbox');
  assert.equal(settings.publicConfig.targetConfigured, true);
  assert.equal(loadSettings({ root, env: {} }).port, 6110);
  assert.equal(loadSettings({ root, env: { TOTO_PORT: '7110' } }).port, 7110);
  assert.equal(loadSettings({ root, env: {}, argv: ['--project', 'CLI'] }).project, 'CLI');
});

test('validates configuration without echoing malformed input or read errors', (t) => {
  const root = temporaryRoot(t);
  const secret = 'invalid-sensitive-value';
  for (const argv of [
    ['--port', secret],
    ['--allow-writes', secret],
    ['--target-url', `https://${secret}@example.test/`],
    ['--target-url', `https://example.test/?key=${secret}`],
    ['--target-url', 'https://example.test/#'],
    ['--target-url', 'http:\\example.test\\'],
    ['--ai-endpoint', `https://example.test/v1/responses?api-key=${secret}`],
    ['--jira-api-version', secret],
    ['--config', secret],
  ]) {
    assert.throws(() => loadSettings({ root, argv, env: {} }), (error) =>
      error.code === 'INVALID_CONFIGURATION' && !error.message.includes(secret));
  }
  assert.throws(() => loadSettings({
    root, env: { TOTO_JIRA_BASE_URL: 'http://example.test' },
  }), { code: 'INVALID_CONFIGURATION' });
  fs.writeFileSync(path.join(root, 'config', 'local.json'), `{"project": "${secret}",}`);
  assert.throws(() => loadSettings({ root, env: {} }), (error) =>
    error.code === 'INVALID_CONFIGURATION' && !error.message.includes(secret));
});

test('serializes public settings without credentials and redacts known plaintext, URL and Basic forms', (t) => {
  const root = temporaryRoot(t);
  const user = 'jira-sample';
  const token = 'jira!token[with+symbols]';
  const settings = loadSettings({
    root,
    env: {
      TOTO_PROJECT: `Test ${token}`,
      TOTO_JIRA_BASE_URL: 'https://example.test',
      TOTO_JIRA_USERNAME: user,
      TOTO_JIRA_TOKEN: token,
    },
  });
  const encoded = encodeURIComponent(token);
  const basic = Buffer.from(`${user}:${token}`).toString('base64');
  assert.equal(settings.integrations.jira.token, token);
  assert.equal(settings.publicConfig.project, 'Test [REDACTED]');
  assert.equal(settings.redact(`${token} ${encoded} ${user} Basic ${basic}`),
    '[REDACTED] [REDACTED] [REDACTED] Basic [REDACTED]');
  assert.doesNotMatch(JSON.stringify(settings.publicConfig), /jira-user|jira!token|example\.test/);
  assert.doesNotMatch(JSON.stringify(settings.integrations), /jira-user|jira!token/);
});

test('Windows credential store is encrypted on disk, reloadable, and takes precedence over the environment', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'private', 'keys.dpapi');
  const secret = '封存的-ai-token';
  writeJson(path.join(root, 'config', 'local.json'), { credentialsFile: 'private/keys.dpapi' });
  sealCredentials({ root, env: {}, input: { TOTO_AI_API_KEY: secret } });
  const cipher = fs.readFileSync(file, 'utf8');
  assert.match(cipher, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.ok(!Buffer.from(cipher, 'base64').includes(Buffer.from(secret)));
  assert.equal(loadSettings({ root, env: {} }).integrations.ai.token, secret);
  const replacement = 'replacement-ai-token';
  assert.equal(loadSettings({ root, env: { TOTO_AI_API_KEY: replacement } }).integrations.ai.token, secret);
  sealCredentials({ root, env: {}, input: JSON.stringify({ TOTO_AI_API_KEY: replacement }) });
  assert.equal(loadSettings({ root, env: {} }).integrations.ai.token, replacement);
  fs.writeFileSync(file, 'invalid-ciphertext');
  assert.throws(() => loadSettings({ root, env: {} }), { code: 'INVALID_CONFIGURATION' });
});

test('non-Windows systems read environment credentials and refuse to save DPAPI files', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = temporaryRoot(t);
  const input = { TOTO_AI_API_KEY: 'demo-key' };
  assert.equal(loadSettings({ root, env: input }).integrations.ai.token, input.TOTO_AI_API_KEY);
  assert.throws(() => sealCredentials({ root, env: {}, input }), { code: 'INVALID_CONFIGURATION' });
  assert.equal(fs.existsSync(path.join(root, 'var')), false);
});

test('does not call a service until the selected integration is configured', async (t) => {
  const root = temporaryRoot(t);
  const { base, requests } = await listen(t, (_, response) => response.end('{}'));
  const settings = loadSettings({ root, env: { TOTO_AI_ENDPOINT: base, TOTO_JIRA_TOKEN: 'test-token' } });
  await assert.rejects(integrate(settings, 'ai', 'Draft a case'), { code: 'INTEGRATION_NOT_CONFIGURED' });
  await assert.rejects(integrate(settings, 'jira', 'DEMO-1'), { code: 'INTEGRATION_NOT_CONFIGURED' });
  await assert.rejects(integrate(settings, 'wiki', '2026'), { code: 'INTEGRATION_NOT_CONFIGURED' });
  assert.deepEqual(requests, []);
});

test('calls configured AI, Jira and Wiki contracts and redacts request and result secrets', async (t) => {
  const root = temporaryRoot(t);
  const aiToken = 'ai-mock-secret';
  const jiraToken = 'jira-mock-secret';
  const wikiToken = 'wiki-mock-secret';
  const username = 'sample-user';
  const { base, requests } = await listen(t, ({ url }, response) => {
    if (url.startsWith('/ai?')) {
      const draft = {
        name: `Demo ${jiraToken}`,
        steps: [{ type: 'api', path: '/demo/api', expectStatus: 200, contains: 'Toto', ignored: aiToken }],
      };
      return response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(draft) } }] }));
    }
    if (url.startsWith('/jira/')) {
      const description = { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: `First ${jiraToken}` }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
      ] };
      return response.end(JSON.stringify({ fields: { summary: 'Jira title', description } }));
    }
    const body = { storage: { value: `<p>One &amp; two ${wikiToken}</p><script>foo()</script><p>Three</p>` } };
    response.end(JSON.stringify({ title: 'Wiki title', body }));
  });
  const settings = loadSettings({ root, env: {
    TOTO_AI_ENDPOINT: `${base}/ai?api-version=fixture`,
    TOTO_AI_MODEL: 'demo-model',
    TOTO_AI_API_KEY: aiToken,
    TOTO_JIRA_BASE_URL: `${base}/jira`,
    TOTO_JIRA_USERNAME: username,
    TOTO_JIRA_TOKEN: jiraToken,
    TOTO_WIKI_BASE_URL: `${base}/wiki`,
    TOTO_WIKI_TOKEN: wikiToken,
  } });
  assert.deepEqual(await integrate(settings, 'ai', `Draft a case ${wikiToken}`), {
    name: 'Demo [REDACTED]',
    steps: [{ type: 'api', path: '/demo/api', expectStatus: 200, contains: 'Toto' }],
  });
  assert.deepEqual(await integrate(settings, 'jira', 'demo-5'), { text: 'Jira title\n\nFirst [REDACTED]\nSecond' });
  assert.deepEqual(await integrate(settings, 'wiki', '2026'), { text: 'Wiki title\n\nOne & two [REDACTED]\nThree' });
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].authorization, `Bearer ${aiToken}`);
  assert.equal(JSON.parse(requests[0].body).store, false);
  assert.equal(JSON.parse(requests[0].body).messages[1].content, 'Draft a case [REDACTED]');
  assert.equal(requests[1].authorization, `Basic ${Buffer.from(`${username}:${jiraToken}`).toString('base64')}`);
  assert.equal(requests[1].url, '/jira/rest/api/3/issue/DEMO-5?fields=summary,description');
  assert.equal(requests[2].authorization, `Bearer ${wikiToken}`);
  assert.equal(requests[2].url, '/wiki/rest/api/content/2026?expand=body.storage');
});

test('rejects redirects, sanitizes upstream failures and times out while reading a response', async (t) => {
  const root = temporaryRoot(t);
  const token = 'mock-error-private-token';
  const { base, requests } = await listen(t, ({ url }, response) => {
    if (url === '/redirect') {
      response.writeHead(302, { location: '/redirect-destination' }).end();
    } else if (url === '/forbidden') {
      response.writeHead(403).end(token);
    } else if (url === '/slow') {
      response.writeHead(200).write('{"choices":');
    }
  });
  const settingsFor = (route, timeoutMs = '5000') => loadSettings({ root, env: {
    TOTO_AI_ENDPOINT: base + route,
    TOTO_AI_MODEL: 'mock',
    TOTO_AI_API_KEY: token,
    TOTO_INTEGRATION_TIMEOUT_MS: timeoutMs,
  } });
  await assert.rejects(integrate(settingsFor('/redirect'), 'ai', 'Draft a case'), { code: 'INTEGRATION_REQUEST_FAILED' });
  await assert.rejects(integrate(settingsFor('/forbidden'), 'ai', 'Draft a case'), (error) =>
    error.code === 'INTEGRATION_HTTP_ERROR' && error.status === 403 && !error.message.includes(token));
  await assert.rejects(integrate(settingsFor('/slow', '250'), 'ai', 'Draft a case'), { code: 'INTEGRATION_TIMEOUT' });
  assert.deepEqual(requests.map(({ url }) => url), ['/redirect', '/forbidden', '/slow']);
});

test('supports Responses API drafts and Jira Server REST v2 without executing generated steps', async (t) => {
  const root = temporaryRoot(t);
  const { base, requests } = await listen(t, ({ url }, response) => {
    if (url.startsWith('/jira/')) {
      return response.end(JSON.stringify({ fields: { summary: 'Server Jira', description: 'Plain text' } }));
    }
    const refused = url.includes('refuse');
    const draft = {
      name: 'API draft',
      steps: [{ type: 'api', path: '/demo/api', method: 'GET', expectStatus: 200,
        headers: { authorization: 'mock-ignored' } }],
    };
    response.end(JSON.stringify({
      status: 'completed',
      output: [{ type: 'message', role: 'assistant',
        content: refused ? [{ type: 'refusal', refusal: 'mock-private' }]
          : [{ type: 'output_text', text: JSON.stringify(draft) }] }],
    }));
  });
  const settingsFor = (suffix = '') => loadSettings({ root, env: {
    TOTO_AI_ENDPOINT: `${base}/v1/responses${suffix}`,
    TOTO_AI_MODEL: 'mock',
    TOTO_JIRA_BASE_URL: `${base}/jira`,
  }, argv: ['--jira-api-version', '2'] });
  assert.deepEqual(await integrate(settingsFor(), 'ai', 'Draft input'), {
    name: 'API draft', steps: [{ type: 'api', path: '/demo/api', expectStatus: 200 }],
  });
  assert.deepEqual(await integrate(settingsFor(), 'jira', 'demo-2'), { text: 'Server Jira\n\nPlain text' });
  await assert.rejects(integrate(settingsFor('?case=refuse'), 'ai', 'Draft input'), (error) =>
    error.code === 'INTEGRATION_RESPONSE_INVALID' && !error.message.includes('mock-private'));
  assert.deepEqual(requests.map(({ url }) => url),
    ['/v1/responses', '/jira/rest/api/2/issue/DEMO-2?fields=summary,description', '/v1/responses?case=refuse']);
  const request = JSON.parse(requests[0].body);
  assert.equal(request.input, 'Draft input');
  assert.equal(request.store, false);
  assert.equal(request.tools, undefined);
});

test('rejects unsafe generated paths, write methods and invalid source identifiers', async (t) => {
  const root = temporaryRoot(t);
  const { base, requests } = await listen(t, ({ url }, response) => {
    const step = { type: 'api', path: '/demo/api', expectStatus: 200, ...{
      '/unsafe-path': { path: '//example.test/' },
      '/write': { method: 'POST' },
      '/write-flag': { write: true },
      '/credential': { path: '/demo/api?api_key=example' },
      '/dynamic': { path: '/demo/{{input}}' },
    }[url] };
    const content = JSON.stringify({ name: 'Demo', steps: [step] });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const settingsFor = (route) => loadSettings({ root, env: {
    TOTO_AI_ENDPOINT: base + route,
    TOTO_AI_MODEL: 'mock',
    TOTO_JIRA_BASE_URL: base,
    TOTO_WIKI_BASE_URL: base,
  } });
  const settings = settingsFor('/unsafe-path');
  const unsafePaths = ['/unsafe-path', '/write', '/write-flag', '/credential', '/dynamic'];
  for (const route of unsafePaths) {
    await assert.rejects(integrate(settingsFor(route), 'ai', 'Draft a case'), { code: 'INTEGRATION_RESPONSE_INVALID' });
  }
  await assert.rejects(integrate(settings, 'jira', '../secret'), { code: 'INVALID_INTEGRATION_INPUT' });
  await assert.rejects(integrate(settings, 'wiki', 'https://example.test'), { code: 'INVALID_INTEGRATION_INPUT' });
  assert.deepEqual(requests.map(({ url }) => url), unsafePaths);
});
