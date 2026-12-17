'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createRunner } = require('../../src/core/runner');

async function host(t, listener) {
  const server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  const runner = createRunner({ db, baseUrl: 'http://127.0.0.1:1', ...options });
  t.after(async () => {
    await runner.close();
    db.close();
  });
  return { db, runner };
}

async function outcome(runner, id, predicate = (result) => !['queued', 'running'].includes(result.status)) {
  const deadline = Date.now() + 20_000;
  do {
    const result = runner.list().find((run) => run.id === id);
    if (result && predicate(result)) return result;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`Test run did not reach the expected state: ${JSON.stringify(runner.list())}`);
}

test('API assertions use encoded test parameters and persist only redacted results', async (t) => {
  let visited;
  const baseUrl = await host(t, (request, response) => {
    visited = request.url;
    response.end('Welcome to Toto');
  });
  const { db, runner } = fixture(t, {
    baseUrl,
    redact: (text) => text.replaceAll('private-value', '[redacted]'),
    adapters: { detail: async (step) => {
      assert.deepEqual(step.value, { enabled: true });
      return 'observed private-value';
    } },
  });
  const spec = {
    name: 'case private-value',
    data: { id: 'a/b?c', expected: 'Toto', config: { enabled: true } },
    steps: [
      { type: 'api', path: '/demo/{{ id }}', expectStatus: 200, contains: '{{expected}}' },
      { type: 'detail', name: 'step private-value', value: '{{config}}' },
    ],
  };
  assert.deepEqual(runner.validate(spec), { writes: false });
  assert.deepEqual(runner.list(), []);
  const first = runner.start(spec);
  assert.equal(first.status, 'queued');
  assert.throws(() => runner.start(spec), { code: 'DUPLICATE_RUN' });
  assert.throws(() => runner.start({
    ...spec,
    name: 'renamed case',
    steps: [{ ...spec.steps[0], method: 'get', metadata: 'ignored by HTTP' }, spec.steps[1]],
  }), { code: 'DUPLICATE_RUN' });
  const reported = await outcome(runner, first.id);
  assert.equal(reported.status, 'passed');
  assert.equal(visited, '/demo/a%2Fb%3Fc');
  assert.deepEqual(reported.steps, [
    { status: 'passed', name: 'api', detail: 'HTTP 200' },
    { status: 'passed', name: 'step [redacted]', detail: 'observed [redacted]' },
  ]);
  const latest = runner.start({ name: 'failure', steps: [{ type: 'api', path: '/', contains: 'missing' }] });
  assert.equal((await outcome(runner, latest.id)).status, 'failed');
  await runner.close();

  const reopened = createRunner({ db, baseUrl });
  assert.deepEqual(reopened.list().map((run) => run.id), [latest.id, first.id]);
  assert.equal(reopened.list()[1].name, 'case [redacted]');
  assert.ok(!JSON.stringify(reopened.list()).includes('private-value'));
  assert.ok(!JSON.stringify(reopened.list()).includes('Welcome to Toto'));
  await reopened.close();
});

test('preflight validates every step, and API requests cannot follow a redirect', async (t) => {
  let calls = 0;
  const baseUrl = await host(t, (request, response) => {
    calls++;
    response.writeHead(302, { location: '/destination' }).end();
  });
  const { runner } = fixture(t, { baseUrl });
  const firstStep = { type: 'api', path: '/' };
  for (const step of [
    { ...firstStep, path: 'http://127.0.0.1:1/' },
    { ...firstStep, path: '/{{undefined}}' },
    { ...firstStep, headers: { Host: '127.0.0.1:1' } },
    { type: 'unknown' },
  ]) {
    assert.throws(() => runner.start({ name: 'invalid', steps: [firstStep, step] }), { code: 'INVALID_TEST_SPEC' });
  }
  const write = { name: 'write', data: { method: 'POST' }, steps: [{ ...firstStep, method: '{{method}}' }] };
  assert.throws(() => runner.validate(write), { code: 'WRITE_DISABLED' });
  assert.throws(() => runner.start(write), { code: 'WRITE_DISABLED' });
  assert.equal(calls, 0);
  assert.deepEqual(runner.list(), []);
  const redirected = runner.start({ name: 'redirect', steps: [firstStep] });
  const run = await outcome(runner, redirected.id);
  assert.equal(run.status, 'failed');
  assert.match(run.steps[0].detail, /redirect/);
  assert.equal(calls, 1);
});

test('target authorization checks normalized API and browser addresses before any dispatch', async (t) => {
  const calls = [];
  const targets = [];
  const baseUrl = await host(t, (request, response) => {
    calls.push(request.url);
    response.end('demo');
  });
  const { runner } = fixture(t, {
    baseUrl,
    allowWrites: true,
    authorizeTarget(url) {
      assert.ok(url instanceof URL);
      targets.push(url.pathname);
      return url.pathname === '/demo';
    },
  });
  const api = { type: 'api', path: '/demo' };
  assert.throws(() => runner.start({
    name: 'manager write', steps: [api, { type: 'api', path: '/demo/%2e%2e/api/run', method: 'POST' }],
  }), { code: 'INVALID_TEST_SPEC' });
  assert.throws(() => runner.start({
    name: 'manager navigation', steps: [{ type: 'browser', path: '/api/state', selector: 'body' }],
  }), { code: 'INVALID_TEST_SPEC' });
  assert.deepEqual(targets, ['/demo', '/api/run', '/api/state']);
  assert.deepEqual(runner.list(), []);
  assert.deepEqual(calls, []);
  const accepted = runner.start({ name: 'demo', steps: [api] });
  assert.equal((await outcome(runner, accepted.id)).status, 'passed');
  assert.deepEqual(calls, ['/demo']);
});

test('Chromium checks the page without dispatching off-origin requests, page writes, or redirects', async (t) => {
  let foreignRequests = 0;
  let browserWrites = 0;
  let redirectArrivals = 0;
  const foreign = await host(t, (_, response) => {
    foreignRequests++;
    response.setHeader('access-control-allow-origin', '*');
    response.end('external response');
  });
  const baseUrl = await host(t, (request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/destination' }).end();
      return;
    }
    if (request.url === '/destination') redirectArrivals++;
    if (request.method === 'POST') browserWrites++;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<main></main><script>
      Promise.allSettled([fetch(${JSON.stringify(foreign)}), fetch('/write', {method: 'POST'})]).then(() => {
        document.querySelector('main').innerHTML = '<h1>Toto</h1>';
      });
    </script>`);
  });
  const { runner } = fixture(t, { baseUrl });
  const step = { type: 'browser', path: '/demo', selector: 'h1', contains: 'Toto' };
  const browser = runner.start({ name: 'browser', steps: [step] });
  const result = await outcome(runner, browser.id);
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(foreignRequests, 0);
  assert.equal(browserWrites, 0);
  const redirected = runner.start({ name: 'redirected browser', steps: [{ ...step, path: '/redirect' }] });
  const redirectResult = await outcome(runner, redirected.id);
  assert.equal(redirectResult.status, 'failed');
  assert.match(redirectResult.steps[0].detail, /redirect/);
  assert.equal(redirectArrivals, 0);
});

test('browser actions can fill, click and assert without dispatching writes or unauthorized requests', async (t) => {
  const requests = [];
  const baseUrl = await host(t, (request, response) => {
    requests.push([request.method, request.url]);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<label>Filter <input id="filter"></label><button id="apply" disabled>Apply</button>
      <p id="result"></p><script>
        Promise.allSettled([fetch('/private'), fetch('/demo', {method: 'POST'})]).then(() => {
          document.querySelector('#apply').disabled = false;
        });
        document.querySelector('#apply').onclick = () => {
          document.querySelector('#result').textContent = document.querySelector('#filter').value;
        };
      </script>`);
  });
  const { runner } = fixture(t, { baseUrl, authorizeTarget: (url) => url.pathname === '/demo' });
  const step = {
    type: 'browser', path: '/demo',
    actions: [
      { type: 'fill', selector: '#filter', value: '{{query}}' },
      { type: 'click', selector: '#apply' },
      { type: 'assertText', selector: '#result', contains: '{{query}}' },
    ],
  };
  const spec = { name: 'browser actions', data: { query: 'notebook' }, steps: [step] };
  for (const actions of [[], [{ type: 'fill', selector: '#filter', value: true }], [{ type: 'evaluate', selector: 'body' }]]) {
    assert.throws(() => runner.validate({ ...spec, steps: [{ ...step, actions }] }), { code: 'INVALID_TEST_SPEC' });
  }
  assert.deepEqual(runner.validate(spec), { writes: false });
  assert.deepEqual(requests, []);
  const result = await outcome(runner, runner.start(spec).id);
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.deepEqual(requests, [['GET', '/demo']]);
});

test('API text assertions stop reading oversized responses and keep later steps queued for skip', async (t) => {
  let later = 0;
  const baseUrl = await host(t, (_, response) => {
    response.write('match');
    response.end(Buffer.alloc(2 * 1024 * 1024, 'x'));
  });
  const { runner } = fixture(t, { baseUrl, adapters: { later: () => { later++; return 'later'; } } });
  const spec = { name: 'large response', steps: [{ type: 'api', path: '/', contains: 'match' }, { type: 'later' }] };
  const result = await outcome(runner, runner.start(spec).id);
  assert.equal(result.status, 'failed');
  assert.match(result.steps[0].detail, /2 MiB/);
  assert.equal(result.steps[1].status, 'skipped');
  assert.equal(later, 0);
});

test('cancellation and timeout signal active adapters and skip later steps', async (t) => {
  let aborted = 0;
  let later = 0;
  const { runner } = fixture(t, {
    adapters: {
      pending: (_, { signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted++; resolve('late result'); }, { once: true });
      }),
      later: async () => { later++; return 'unexpected'; },
    },
  });
  const cancelled = runner.start({ name: 'cancel', steps: [{ type: 'pending' }, { type: 'later' }] });
  await outcome(runner, cancelled.id, (result) => result.steps[0].status === 'running');
  assert.equal(runner.cancel(cancelled.id), true);
  assert.equal(runner.cancel(cancelled.id), false);
  const result = await outcome(runner, cancelled.id);
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.steps.map((step) => step.status), ['cancelled', 'skipped']);

  const timeout = runner.start({ name: 'timeout', steps: [{ type: 'pending', timeoutMs: 30 }, { type: 'later' }] });
  const timedOut = await outcome(runner, timeout.id);
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.steps[0].detail, /timed out/);
  assert.equal(aborted, 2);
  assert.equal(later, 0);
});

test('an unconfirmed API write reserves its operation and cannot be started again', async (t) => {
  let dispatches = 0;
  let received;
  const dispatched = new Promise((resolve) => { received = resolve; });
  const baseUrl = await host(t, (request, response) => {
    dispatches++;
    if (request.url === '/confirm') {
      response.end('confirmed');
      return;
    }
    received();
  });
  const { db, runner } = fixture(t, { baseUrl, allowWrites: true });
  const operation = { type: 'api', method: 'POST', path: '/write', operationKey: 'item-1' };
  const first = runner.start({ name: 'write', steps: [operation] });
  assert.deepEqual(runner.validate({ name: 'validation only', steps: [operation] }), { writes: true });
  assert.throws(() => runner.start({ name: 'different payload', steps: [{ ...operation, body: 'different' }] }), {
    code: 'DUPLICATE_RUN',
  });
  await dispatched;
  assert.equal(runner.cancel(first.id), true);
  const result = await outcome(runner, first.id);
  assert.equal(result.status, 'unknown');
  assert.equal(result.steps[0].status, 'unknown');
  assert.throws(() => runner.start({
    name: 'same request',
    steps: [{
      ...operation, method: 'post', body: '', operationKey: 'different', metadata: 'ignored',
      headers: { 'X-Trace-Id': 'unrelated' }, timeoutMs: 25, contains: 'changed',
    }],
  }), {
    code: 'UNKNOWN_WRITE',
  });
  await runner.close();
  const reopened = createRunner({ db, baseUrl, allowWrites: true });
  assert.throws(() => reopened.start({ name: 'different request', steps: [{ ...operation, body: 'different' }] }), {
    code: 'UNKNOWN_WRITE',
  });
  const next = reopened.start({ name: 'confirmed write', steps: [{ ...operation, path: '/confirm', operationKey: 'item-2' }] });
  assert.equal((await outcome(reopened, next.id)).status, 'passed');
  assert.equal(dispatches, 2);
  await reopened.close();
});

test('a queued write can be cancelled without dispatching or reserving its operation', async (t) => {
  let dispatches = 0;
  const { runner } = fixture(t, {
    allowWrites: true,
    adapters: { write: () => { dispatches++; return 'confirmed'; } },
  });
  const spec = { name: 'write', steps: [{ type: 'write', write: true, operationKey: 'item' }] };
  const first = runner.start(spec);
  assert.equal(runner.cancel(first.id), true);
  const result = await outcome(runner, first.id);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.steps[0].status, 'skipped');
  assert.equal(dispatches, 0);
  assert.equal((await outcome(runner, runner.start(spec).id)).status, 'passed');
  assert.equal(dispatches, 1);
});

test('legacy recovery preserves completed steps and blocks writes when old unknown identity cannot be rechecked', async (t) => {
  const adapters = { read: () => 'done', write: () => 'confirmed' };
  const { db, runner } = fixture(t, { allowWrites: true, adapters });
  const readSpec = { name: 'read', steps: [{ type: 'read' }] };
  const completed = await outcome(runner, runner.start(readSpec).id);
  assert.equal(completed.status, 'passed');
  await runner.close();
  db.prepare("UPDATE public_test_runs SET status = 'running' WHERE id = ?").run(completed.id);
  db.prepare('INSERT INTO public_test_runs VALUES (?, ?, ?, ?, ?)').run(
    'older', 'previous write', 'old-run-hash', 'running', new Date().toISOString(),
  );
  db.prepare('INSERT INTO public_test_steps VALUES (?, 0, ?, ?, NULL, ?, NULL)').run(
    'older', 'api', 'running', 'old-write-hash',
  );
  const reopened = createRunner({ db, baseUrl: 'http://127.0.0.1:1', allowWrites: true, adapters });
  try {
    assert.equal((await outcome(reopened, completed.id)).status, 'passed');
    assert.equal((await outcome(reopened, 'older')).status, 'unknown');
    assert.throws(() => reopened.start({ name: 'write', steps: [{ type: 'write', write: true }] }), {
      code: 'UNKNOWN_WRITE',
    });
    assert.equal((await outcome(reopened, reopened.start(readSpec).id)).status, 'passed');
  } finally {
    await reopened.close();
  }
});

test('reopening after process loss interrupts reads and retains uncertainty for a dispatched write', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'toto-runner-test-'));
  const dbPath = path.join(directory, 'runner.sqlite');
  const baseUrl = 'http://127.0.0.1:1';
  let db;
  t.after(() => {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  execFileSync(process.execPath, ['--no-warnings', '-e', `
    const [dbPath, runnerPath, baseUrl] = process.argv.slice(1);
    const { DatabaseSync } = require('node:sqlite');
    const { createRunner } = require(runnerPath);
    const runner = createRunner({
      db: new DatabaseSync(dbPath), baseUrl, allowWrites: true,
      adapters: { read: () => new Promise(() => {}), write: () => process.exit(0) },
    });
    runner.start({ name: 'read', steps: [{ type: 'read' }] });
    runner.start({ name: 'write', steps: [{ type: 'write', write: true, operationKey: 'object' }, { type: 'read' }] });
  `, dbPath, require.resolve('../../src/core/runner'), baseUrl]);
  db = new DatabaseSync(dbPath);
  const runner = createRunner({ db, baseUrl, allowWrites: true, adapters: { write: async () => 'new result' } });
  const [write, read] = runner.list();
  assert.equal(read.status, 'interrupted');
  assert.equal(read.steps[0].status, 'interrupted');
  assert.equal(write.status, 'unknown');
  assert.deepEqual(write.steps.map((step) => step.status), ['unknown', 'skipped']);
  assert.throws(() => runner.start({ name: 'write again', steps: [{ type: 'write', write: true, operationKey: 'object' }] }), {
    code: 'UNKNOWN_WRITE',
  });
  await runner.close();
  assert.throws(() => runner.start({ name: 'closed', steps: [{ type: 'write' }] }), { code: 'RUNNER_CLOSED' });
});
