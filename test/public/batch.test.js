'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createRunner } = require('../../src/core/runner');
const { createPlans } = require('../../src/core/plans');
const { createBatch } = require('../../src/core/batch');

const validate = spec => JSON.stringify(spec);
const api = (path, method = 'GET') => ({ type: 'api', method, path });

async function eventually(check) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = check();
    if (result) return result;
    await delay(15);
  }
  assert.fail('Timed out waiting for the expected state.');
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toto-batch-'));
  const file = path.join(dir, 'test.db');
  const traffic = [];
  const held = new Map();
  const target = http.createServer((request, response) => {
    traffic.push([request.method, request.url]);
    response.on('close', () => {
      if (held.get(request.url) === response) held.delete(request.url);
    });
    if (request.url.startsWith('/hold')) held.set(request.url, response);
    else response.end('ok');
  }).listen(0, '127.0.0.1');
  await once(target, 'listening');
  const baseUrl = `http://127.0.0.1:${target.address().port}/`;
  let current;
  t.after(async () => {
    await current?.close();
    target.closeAllConnections();
    await new Promise(resolve => target.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  function open(environment = 'test') {
    const db = new DatabaseSync(file);
    const settings = { project: 'demo', environment, allowWrites: true, targetUrl: baseUrl, redact: String };
    const runner = createRunner({ db, baseUrl, allowWrites: true });
    const plans = createPlans(db, settings, runner, baseUrl, validate, '');
    const audit = [];
    const batch = createBatch({ db, runner, plans, settings, validate, baseUrl, audit: (...entry) => audit.push(entry) });
    const call = (action, input) => batch.call(action, input);
    const get = id => call('get', { id });
    const save = (name, steps, _revision) => plans.save({ name, steps, _revision }).case;
    const selection = (cases, options = {}) => ({
      title: '试验批次', cases: cases.map(spec => ({ name: spec.name, revision: spec._revision })), ...options,
    });
    const create = (cases, options) => {
      const input = selection(cases, options);
      return call('create', { ...input, previewDigest: call('prepare', input).digest });
    };
    const close = async () => {
      await batch.close();
      await runner.close();
      db.close();
      current = undefined;
    };
    current = { db, runner, plans, batch, call, get, save, selection, create, audit, close };
    return current;
  }
  return { open, traffic, held, release: route => held.get(route)?.end('ok'), file, baseUrl };
}

test('preflight locks case and rule revisions and starts no work until explicitly requested', async t => {
  const target = await fixture(t);
  const { call, get, save, selection } = target.open();
  let spec = save('查询', [api('/original')]);
  const rule = call('saveRule', { key: 'checks', title: '规则甲', minCasesPercent: 100, minStepsPercent: 100 });
  const options = { ruleKey: rule.key, ruleRevision: rule.revision };
  const input = selection([spec], options);
  const preview = call('prepare', input);
  assert.deepEqual(target.traffic, []);
  spec = save(spec.name, [api('/frozen')], spec._revision);
  assert.throws(() => call('create', { ...input, previewDigest: preview.digest }), { status: 400 });
  const revised = selection([spec], options);
  const job = call('create', { ...revised, previewDigest: call('prepare', revised).digest });
  assert.deepEqual(target.traffic, []);
  call('saveRule', { key: rule.key, revision: rule.revision, title: '规则乙', minCasesPercent: 50, minStepsPercent: 50 });
  assert.throws(() => call('saveRule', { key: rule.key, revision: rule.revision, title: '过期编辑', minCasesPercent: 0, minStepsPercent: 0 }), { status: 400 });
  save(spec.name, [api('/newer')], spec._revision);
  call('start', { id: job.id });
  const done = await eventually(() => get(job.id).status === 'completed' && get(job.id));
  assert.equal(done.items[0].status, 'passed');
  assert.equal(done.snapshot.rule.revision, 1);
  assert.equal(done.snapshot.rule.title, '规则甲');
  assert.deepEqual(target.traffic, [['GET', '/frozen']]);
  const check = call('recalculate', { id: done.sealId });
  assert.equal(check.passed, true);
  assert.deepEqual(check.totals, { cases: 1, casesPassed: 1, casesFailed: 0, casesUnknown: 0, casesIncomplete: 0, steps: 1, stepsPassed: 1 });
  assert.equal(call('recalculate', { id: done.sealId, ruleKey: rule.key, ruleRevision: 2 }).rule.title, '规则乙');
  assert.equal(call('listQuality', { id: done.sealId }).length, 2);
});

test('independent readers respect concurrency and a pause stops new dispatches', async t => {
  const target = await fixture(t);
  const { call, get, save, create } = target.open();
  const job = create([
    save('A', [api('/hold-a')]), save('B', [api('/hold-b')]), save('C', [api('/next')]),
  ], { concurrency: 2 });
  call('start', { id: job.id });
  await eventually(() => target.held.size === 2);
  assert.equal(call('pause', { id: job.id }).status, 'pausing');
  target.release('/hold-a');
  target.release('/hold-b');
  await eventually(() => get(job.id).status === 'paused');
  assert.deepEqual(target.traffic, [['GET', '/hold-a'], ['GET', '/hold-b']]);
  call('resume', { id: job.id });
  await eventually(() => get(job.id).status === 'completed');
  assert.equal(get(job.id).spent, 3);
  assert.deepEqual(target.traffic, [['GET', '/hold-a'], ['GET', '/hold-b'], ['GET', '/next']]);
});

test('reopening after interruption resumes the first unfinished read step and preserves its spent budget', async t => {
  const target = await fixture(t);
  const before = target.open();
  const job = before.create([before.save('续跑', [api('/done'), api('/hold-continue'), api('/last')])], { budget: 5 });
  before.call('start', { id: job.id });
  await eventually(() => target.held.has('/hold-continue'));
  await before.close();
  const different = target.open('other');
  assert.throws(() => different.call('resume', { id: job.id }), { status: 400 });
  await different.close();
  const after = target.open();
  const paused = after.get(job.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.spent, 3);
  assert.equal(paused.items[0].offset, 1);
  assert.equal(paused.items[0].attempts[0].report.steps[0].status, 'passed');
  // The target may still be closing the old aborted request before it admits the resumed request.
  await eventually(() => !target.held.has('/hold-continue'));
  after.call('resume', { id: job.id });
  await eventually(() => target.held.has('/hold-continue'));
  target.release('/hold-continue');
  const done = await eventually(() => after.get(job.id).status === 'completed' && after.get(job.id));
  assert.deepEqual(target.traffic.map(([, route]) => route), ['/done', '/hold-continue', '/hold-continue', '/last']);
  assert.equal(done.spent, 5);
  assert.equal(after.call('recalculate', { id: done.sealId }).totals.stepsPassed, 3);
  assert.deepEqual(done.items[0].attempts.map(item => item.offset), [0, 1]);
});

test('a write must be approved and an unknown write cannot be repeated', async t => {
  const target = await fixture(t);
  const { call, get, save, create, batch, runner } = target.open();
  const spec = save('写操作', [api('/hold-write', 'POST')]);
  const reject = create([spec]);
  call('approve', { id: reject.id, position: 0, by: 'tester', decision: 'reject' });
  call('start', { id: reject.id });
  await eventually(() => get(reject.id).status === 'completed');
  assert.deepEqual(target.traffic, []);
  assert.equal(get(reject.id).items[0].status, 'rejected');

  const job = create([spec]);
  assert.equal(batch.ownsPlan(job.items[0].planId), true);
  call('start', { id: job.id });
  await eventually(() => get(job.id).status === 'waiting');
  assert.deepEqual(target.traffic, []);
  call('approve', { id: job.id, position: 0, by: 'tester', decision: 'approve' });
  call('resume', { id: job.id });
  await eventually(() => target.held.has('/hold-write'));
  call('cancel', { id: job.id });
  const cancelled = await eventually(() => get(job.id).status === 'cancelled' && get(job.id));
  assert.equal(cancelled.items[0].status, 'unknown');
  assert.throws(() => call('resume', { id: job.id }), { status: 400 });
  assert.throws(() => runner.start(spec), { code: 'UNKNOWN_WRITE' });
  assert.deepEqual(target.traffic, [['POST', '/hold-write']]);
  const quality = call('recalculate', { id: cancelled.sealId });
  assert.equal(quality.passed, false);
  assert.equal(quality.totals.casesUnknown, 1);
});

test('a completed write is preserved while its interrupted read-only verification resumes', async t => {
  const target = await fixture(t);
  const before = target.open();
  const spec = before.save('写入后读回', [api('/write', 'POST'), api('/hold-verify')]);
  const job = before.create([spec], { budget: 3 });
  before.call('approve', { id: job.id, position: 0, by: 'tester', decision: 'approve' });
  before.call('start', { id: job.id });
  await eventually(() => target.held.has('/hold-verify'));
  await before.close();
  const after = target.open();
  assert.equal(after.get(job.id).status, 'paused');
  await eventually(() => !target.held.has('/hold-verify'));
  after.call('resume', { id: job.id });
  await eventually(() => target.held.has('/hold-verify'));
  target.release('/hold-verify');
  const done = await eventually(() => after.get(job.id).status === 'completed' && after.get(job.id));
  assert.deepEqual(target.traffic, [['POST', '/write'], ['GET', '/hold-verify'], ['GET', '/hold-verify']]);
  assert.deepEqual(done.items[0].attempts.map(item => item.offset), [0, 1]);
  assert.equal(after.call('recalculate', { id: done.sealId }).passed, true);
});

test('standalone evidence is automatically sealed and validation rejects changed bytes', async t => {
  const target = await fixture(t);
  const { call, runner, db } = target.open();
  const run = runner.start({ name: '单次', steps: [api('/success')] });
  await runner.wait(run.id);
  const seal = call('listSeals').find(row => row.sourceId === run.id);
  assert.ok(seal);
  assert.equal(call('seal', { kind: 'run', id: run.id }).id, seal.id);
  const verified = call('verifySeal', { id: seal.id, digest: seal.digest });
  assert.equal(verified.valid, true);
  assert.equal(verified.manifest.binding.target, target.baseUrl);
  assert.equal(call('recalculate', { id: seal.id }).passed, true);
  assert.equal(call('verifySeal', { id: seal.id, digest: '0'.repeat(64) }).valid, false);
  db.prepare("UPDATE batch_seals SET body=body||' ' WHERE id=?").run(seal.id);
  assert.equal(call('verifySeal', { id: seal.id }).valid, false);
  assert.throws(() => call('recalculate', { id: seal.id }), { status: 400 });
});

test('abrupt process termination keeps the dispatched write unknown after the service recovers', async t => {
  const target = await fixture(t);
  const before = target.open();
  const spec = before.save('故障时写入', [api('/hold-crash', 'POST')]);
  const job = before.create([spec]);
  before.call('approve', { id: job.id, position: 0, by: 'tester', decision: 'approve' });
  await before.close();
  // Use a separate real process, so the runner cannot run its normal shutdown path.
  const modulePaths = ['runner', 'plans', 'batch'].map(name => require.resolve(`../../src/core/${name}`));
  const child = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const [runnerPath, plansPath, batchPath, file, baseUrl, id] = process.argv.slice(1);
    const db = new DatabaseSync(file);
    const settings = { project: 'demo', environment: 'test', allowWrites: true, targetUrl: baseUrl, redact: String };
    const validate = spec => JSON.stringify(spec);
    const runner = require(runnerPath).createRunner({ db, baseUrl, allowWrites: true });
    const plans = require(plansPath).createPlans(db, settings, runner, baseUrl, validate, '');
    const batch = require(batchPath).createBatch({ db, settings, runner, plans, validate, baseUrl });
    batch.call('start', { id });
  `, ...modulePaths, target.file, target.baseUrl, job.id], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    await eventually(() => target.held.has('/hold-crash'));
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const after = target.open();
  const done = after.get(job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.items[0].status, 'unknown');
  assert.equal(done.items[0].attempts[0].report.steps[0].status, 'unknown');
  assert.equal(after.call('recalculate', { id: done.sealId }).passed, false);
  assert.throws(() => after.runner.start(spec), { code: 'UNKNOWN_WRITE' });
  assert.deepEqual(target.traffic, [['POST', '/hold-crash']]);
});
