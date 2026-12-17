'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { setImmediate: defer } = require('node:timers/promises');

const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 120_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BROWSER_ACTIONS = 50;
const READ_METHODS = new Set(['GET', 'HEAD']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TRANSPORT_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'expect',
]);
const PARAMETER = /\{\{\s*([\w.-]+)\s*\}\}/g;

class RunnerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function invalid(message) {
  return new RunnerError('INVALID_TEST_SPEC', message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function transformJson(value, replace = (value) => value, field = '', depth = 0) {
  if (depth > 40) throw invalid('Test data is too deeply nested.');
  if (typeof value === 'string') return replace(value, field);
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item) => transformJson(item, replace, '', depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [
      key, transformJson(value[key], replace, depth === 0 ? key : '', depth + 1),
    ]));
  }
  throw invalid('Test data and steps must use JSON values.');
}

function interpolate(value, field, data) {
  const matches = [...value.matchAll(PARAMETER)];
  if (!matches.length) return value;
  function parameter(key) {
    if (!Object.hasOwn(data, key)) throw invalid('A test data parameter is missing.');
    return data[key];
  }
  if (field !== 'path' && matches.length === 1 && value === matches[0][0]) {
    return transformJson(parameter(matches[0][1]));
  }
  return value.replace(PARAMETER, (_, key) => {
    const item = parameter(key);
    if (item === null || typeof item === 'object') throw invalid('Embedded test parameters must be scalar.');
    try {
      return field === 'path' ? encodeURIComponent(item) : String(item);
    } catch {
      throw invalid('A test data parameter cannot be encoded.');
    }
  });
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sameOrigin(url, origin) {
  return url.origin === origin && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}

function targetUrl(path, base) {
  if (typeof path !== 'string' || !path.trim()) throw invalid('The step needs a target path.');
  let url;
  try {
    url = new URL(path, base);
  } catch {
    throw invalid('The target path is invalid.');
  }
  if (!sameOrigin(url, base.origin)) throw invalid('The target must use the configured origin.');
  return url;
}

function apiRequest(step, target, method) {
  try {
    if (step.headers !== undefined && !isRecord(step.headers)) throw invalid('API headers must be an object.');
    const headers = new Headers(step.headers);
    for (const header of headers.keys()) {
      if (TRANSPORT_HEADERS.has(header)) throw invalid('The test cannot override transport headers.');
    }
    let body = step.body;
    if (body !== undefined && typeof body !== 'string') {
      body = JSON.stringify(body);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
    body = body?.toWellFormed();
    return { request: new Request(target, { method, headers, body, redirect: 'manual' }), body };
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw invalid('The API request is invalid.');
  }
}

function assertAuthorized(url, authorizeTarget) {
  let authorized;
  try {
    authorized = authorizeTarget(new URL(url));
  } catch {
    throw invalid('Unable to verify authorization for the selected target.');
  }
  if (authorized === false) throw invalid('The selected target is not authorized.');
}

function selectorPresent(selector) {
  return typeof selector === 'string' && selector.trim().length > 0;
}

function browserActions(step) {
  if (step.selector !== undefined && !selectorPresent(step.selector)) throw invalid('The browser selector is invalid.');
  if ((step.actions === undefined || step.contains !== undefined) && step.selector === undefined) {
    throw invalid('A browser step needs a selector or browser actions. A step text assertion needs a selector.');
  }
  if (step.actions === undefined) return [];
  if (!Array.isArray(step.actions) || step.actions.length < 1 || step.actions.length > MAX_BROWSER_ACTIONS) {
    throw invalid(`A browser step needs between 1 and ${MAX_BROWSER_ACTIONS} actions.`);
  }
  return Array.from(step.actions, (action) => {
    if (!isRecord(action) || !selectorPresent(action.selector)) throw invalid('Each browser action needs a selector.');
    const { type, selector, value, contains } = action;
    if (type === 'click') return { type, selector };
    if (type === 'fill' && typeof value === 'string') return { type, selector, value };
    if (type === 'assertText' && typeof contains === 'string') return { type, selector, contains };
    throw invalid('Use click, fill with a string value, or assertText with expected text.');
  });
}

function prepareStep(step, { base, adapters, allowWrites, authorizeTarget }) {
  if (!isRecord(step) || typeof step.type !== 'string' || !step.type.trim()) {
    throw invalid('Each step needs a type.');
  }
  if (step.name !== undefined && (typeof step.name !== 'string' || !step.name.trim())) {
    throw invalid('The step name must be a nonempty string.');
  }
  if (step.write !== undefined && typeof step.write !== 'boolean') {
    throw invalid('The write flag must be a boolean.');
  }
  if (step.operationKey !== undefined && (typeof step.operationKey !== 'string' || !step.operationKey.trim())) {
    throw invalid('The operation key must be a nonempty string.');
  }
  const timeoutMs = step.timeoutMs ?? DEFAULT_TIMEOUT;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT) {
    throw invalid('Step timeout must be between 1 and 120000 milliseconds.');
  }

  const { name = step.type, operationKey, ...inputs } = step;
  let request;
  let target;
  let adapter;
  let actions;
  let identity = inputs;
  let writeAction;
  let writes = step.write === true;
  if (step.type === 'api' || step.type === 'browser') {
    target = targetUrl(step.path, base);
    assertAuthorized(target, authorizeTarget);
    inputs.path = target.href;
    inputs.expectStatus = step.expectStatus ?? 200;
    if (!Number.isInteger(inputs.expectStatus) || inputs.expectStatus < 100 || inputs.expectStatus > 599) {
      throw invalid('The expected HTTP status is invalid.');
    }
    if (step.contains !== undefined && typeof step.contains !== 'string') {
      throw invalid('The expected text must be a string.');
    }
  }
  if (step.type === 'api') {
    if (target.hash) throw invalid('API paths cannot contain a fragment.');
    const method = step.method === undefined ? 'GET' : String(step.method).toUpperCase();
    if (!READ_METHODS.has(method) && !WRITE_METHODS.has(method)) throw invalid('The HTTP method is unsupported.');
    writes ||= WRITE_METHODS.has(method);
    const api = apiRequest(step, target, method);
    request = api.request;
    writeAction = ['api', request.method, request.url, api.body ?? ''];
    identity = {
      type: step.type,
      method: request.method,
      path: request.url,
      body: api.body ?? null,
      headers: Object.fromEntries(request.headers),
      expectStatus: inputs.expectStatus,
      contains: step.contains ?? null,
    };
    inputs.method = request.method;
  } else if (step.type === 'browser') {
    actions = browserActions(step);
    writeAction = ['browser', target.href, actions.filter(({ type }) => type !== 'assertText')];
    identity = {
      type: step.type,
      path: target.href,
      actions,
      expectStatus: inputs.expectStatus,
      selector: step.selector ?? null,
      contains: step.contains ?? null,
    };
  } else {
    adapter = adapters.get(step.type);
    if (!adapter) throw invalid('The step type is unsupported.');
  }
  if (writes && !allowWrites) throw new RunnerError('WRITE_DISABLED', 'Write steps are disabled.');

  let writeKey = null;
  let legacyWriteKey = null;
  if (writes) {
    // Built-in requests use their outbound action; trusted adapters own the meaning of their inputs.
    const { timeoutMs, expectStatus, contains, write, headers, ...action } = inputs;
    writeKey = `v2:${fingerprint([base.origin, writeAction ?? action])}`;
    legacyWriteKey = fingerprint([base.origin, action]);
  }
  const operation = writes ? operationKey?.trim() ?? null : null;
  return {
    step, name, target, request, adapter, actions, timeoutMs, writeKey, legacyWriteKey,
    operationKey: operation === null ? null : fingerprint([base.origin, operation]),
    identity: { ...identity, operationKey: operation, timeoutMs, write: writes },
  };
}

function stepFailure(message) {
  return new RunnerError('STEP_FAILED', message);
}

function isRedirect(status) {
  return status >= 300 && status < 400;
}

function assertStatus(status, expected) {
  if (isRedirect(status)) throw stepFailure(`HTTP ${status} redirect was blocked.`);
  if (status !== expected) throw stepFailure(`Expected HTTP ${expected}, received HTTP ${status}.`);
}

async function readResponseText(body) {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        return parts.join('') + decoder.decode();
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw stepFailure('The response exceeded the 2 MiB text assertion limit.');
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function executeApi(prepared, signal) {
  const { request, step, writeKey } = prepared;
  const response = await fetch(request, { signal });
  try {
    assertStatus(response.status, step.expectStatus ?? 200);
    if (writeKey && !response.ok) throw stepFailure(`HTTP ${response.status} did not confirm the write.`);
    if (step.contains !== undefined && !(await readResponseText(response.body)).includes(step.contains)) {
      throw stepFailure('The response did not contain the expected text.');
    }
    return `HTTP ${response.status}`;
  } finally {
    if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
  }
}

async function assertPageText(locator, contains, timeout) {
  await locator.waitFor({ state: 'visible', timeout });
  if (contains !== undefined && !(await locator.innerText({ timeout })).includes(contains)) {
    throw stepFailure('The page element did not contain the expected text.');
  }
}

async function executeBrowser(prepared, signal, authorizeTarget) {
  const { step, target, actions, timeoutMs } = prepared;
  let browser;
  try {
    const { chromium } = require('playwright');
    browser = await chromium.launch({ timeout: timeoutMs });
  } catch {
    throw stepFailure('Unable to start Chromium. Check the Playwright and Chromium installation.');
  }
  let closing;
  function closeBrowser() {
    closing ??= browser.close().catch(() => {});
    return closing;
  }
  signal.addEventListener('abort', closeBrowser, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    await context.routeWebSocket('**/*', (socket) => socket.close());
    let redirectStatus;
    await context.route('**/*', async (route) => {
      let response;
      try {
        const request = route.request();
        const url = new URL(request.url());
        if (!sameOrigin(url, target.origin) || !READ_METHODS.has(request.method())) {
          await route.abort('blockedbyclient');
          return;
        }
        assertAuthorized(url, authorizeTarget);
        response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: timeoutMs });
        if (isRedirect(response.status())) {
          if (request.isNavigationRequest()) redirectStatus = response.status();
          await route.abort('blockedbyclient');
          return;
        }
        await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
      }
    });
    const page = await context.newPage();
    context.on('page', (popup) => popup.close().catch(() => {}));
    let response;
    try {
      response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    } catch (error) {
      if (redirectStatus !== undefined) assertStatus(redirectStatus, step.expectStatus ?? 200);
      throw error;
    }
    if (!response) throw stepFailure('The browser did not receive a navigation response.');
    assertStatus(response.status(), step.expectStatus ?? 200);
    for (const action of actions) {
      signal.throwIfAborted();
      const locator = page.locator(action.selector);
      if (action.type === 'click') await locator.click({ timeout: timeoutMs });
      else if (action.type === 'fill') await locator.fill(action.value, { timeout: timeoutMs });
      else await assertPageText(locator, action.contains, timeoutMs);
    }
    if (step.selector !== undefined) await assertPageText(page.locator(step.selector), step.contains, timeoutMs);
    if (page.url() !== target.href) throw stepFailure('The browser navigated away from the selected address.');
    return `HTTP ${response.status()}, browser assertion passed`;
  } finally {
    signal.removeEventListener('abort', closeBrowser);
    await closeBrowser();
  }
}

async function executeAdapter(prepared, signal, baseUrl) {
  let rejectOnAbort;
  const abort = new Promise((resolve, reject) => { rejectOnAbort = () => reject(signal.reason); });
  signal.addEventListener('abort', rejectOnAbort, { once: true });
  try {
    signal.throwIfAborted();
    // Adapters are trusted code and must stop their work and release resources on abort.
    const result = await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return prepared.adapter(prepared.step, { signal, baseUrl });
    }), abort]);
    if (typeof result !== 'string') throw stepFailure('The adapter did not return a result string.');
    return result;
  } finally {
    signal.removeEventListener('abort', rejectOnAbort);
  }
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function createRunner({ db, baseUrl, redact = (text) => text, allowWrites = false, adapters = {}, authorizeTarget = () => true }) {
  const base = new URL(baseUrl);
  if (!sameOrigin(base, base.origin)) throw invalid('The configured base URL must be HTTP or HTTPS.');
  if (typeof authorizeTarget !== 'function') throw invalid('Target authorization must be a function.');
  adapters = new Map(Object.entries(adapters));
  if ([...adapters.values()].some((adapter) => typeof adapter !== 'function')) throw invalid('Adapters must be functions.');
  const active = new Map();
  const observers = new Set();
  let shutdown;

  db.exec(`
    CREATE TABLE IF NOT EXISTS public_test_runs (
      id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS public_test_active_run ON public_test_runs(fingerprint)
      WHERE status IN ('queued', 'running');
    CREATE TABLE IF NOT EXISTS public_test_steps (
      run_id TEXT NOT NULL REFERENCES public_test_runs(id),
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      write_key TEXT,
      operation_key TEXT,
      PRIMARY KEY (run_id, position)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS public_test_unsettled_write ON public_test_steps(write_key)
      WHERE status IN ('running', 'unknown');
    CREATE UNIQUE INDEX IF NOT EXISTS public_test_unsettled_operation ON public_test_steps(operation_key)
      WHERE status IN ('running', 'unknown');
  `);

  const runStatus = db.prepare('UPDATE public_test_runs SET status = ? WHERE id = ?');
  const stepStatus = db.prepare('UPDATE public_test_steps SET status = ?, detail = ? WHERE run_id = ? AND position = ?');
  const skipSteps = db.prepare("UPDATE public_test_steps SET status = 'skipped' WHERE run_id = ? AND status = 'queued'");
  const unsettled = db.prepare(`
    SELECT status FROM public_test_steps
    WHERE status IN ('queued', 'running', 'unknown') AND (write_key IN (?, ?) OR operation_key = ?)
      AND (run_id <> ? OR status <> 'queued')
    ORDER BY status = 'unknown' DESC LIMIT 1
  `);
  const legacyUnknown = db.prepare(`
    SELECT 1 FROM public_test_steps
    WHERE status = 'unknown' AND write_key IS NOT NULL AND write_key NOT GLOB 'v2:*'
    LIMIT 1
  `);
  const duplicate = db.prepare("SELECT id FROM public_test_runs WHERE fingerprint = ? AND status IN ('queued', 'running')");
  const insertRun = db.prepare("INSERT INTO public_test_runs (id, name, fingerprint, status, created_at) VALUES (?, ?, ?, 'queued', ?)");
  const insertStep = db.prepare("INSERT INTO public_test_steps (run_id, position, name, status, write_key, operation_key) VALUES (?, ?, ?, 'queued', ?, ?)");
  const reportRows = db.prepare(`
    SELECT r.id, r.name, r.status, r.created_at AS createdAt, s.position, s.name AS stepName,
           s.status AS stepStatus, s.detail
    FROM public_test_runs r JOIN public_test_steps s ON s.run_id = r.id
    ORDER BY r.rowid DESC, s.position
  `);
  const oneReport = db.prepare(`
    SELECT r.id, r.name, r.status, r.created_at AS createdAt, s.name AS stepName,
           s.status AS stepStatus, s.detail
    FROM public_test_runs r JOIN public_test_steps s ON s.run_id = r.id
    WHERE r.id = ? ORDER BY s.position
  `);
  const interruptedSteps = db.prepare(`
    UPDATE public_test_steps
    SET status = CASE WHEN write_key IS NOT NULL THEN 'unknown' ELSE 'interrupted' END,
        detail = CASE WHEN write_key IS NOT NULL THEN 'The write result is unknown after interruption.'
                      ELSE 'Execution was interrupted before a result was recorded.' END
    WHERE run_id = ? AND status = 'running'
  `);
  const hasUnknown = db.prepare("SELECT 1 FROM public_test_steps WHERE run_id = ? AND status = 'unknown'");
  const hasUnfinished = db.prepare("SELECT 1 FROM public_test_steps WHERE run_id = ? AND status <> 'passed'");

  function recover(id) {
    interruptedSteps.run(id);
    skipSteps.run(id);
    const status = hasUnknown.get(id) ? 'unknown' : hasUnfinished.get(id) ? 'interrupted' : 'passed';
    runStatus.run(status, id);
  }

  // The application opens one runner per execution database before accepting work.
  transaction(db, () => {
    for (const { id } of db.prepare("SELECT id FROM public_test_runs WHERE status IN ('queued', 'running')").all()) recover(id);
  });

  function safeText(value) {
    try {
      const safe = redact(value);
      return typeof safe === 'string' ? safe.slice(0, 2000) : '[redacted]';
    } catch {
      return '[redacted]';
    }
  }

  function checkWrite(prepared, id) {
    if (!prepared.writeKey) return;
    const previous = unsettled.get(prepared.writeKey, prepared.legacyWriteKey, prepared.operationKey, id);
    if (previous?.status === 'unknown') {
      throw new RunnerError('UNKNOWN_WRITE', 'A previous attempt has an unknown write result. Verify its outcome before any further attempt.');
    }
    // Older hashes can include incidental fields. Without the request, a different hash does not rule out a repeated write.
    if (legacyUnknown.get()) {
      throw new RunnerError('UNKNOWN_WRITE', 'Verify the unresolved write in the earlier run history before starting another write.');
    }
    if (previous) throw new RunnerError('DUPLICATE_RUN', 'The write is already in progress.');
  }

  function stopRun(id, status, position, detail) {
    transaction(db, () => {
      if (position !== undefined) stepStatus.run(status, safeText(detail), id, position);
      skipSteps.run(id);
      runStatus.run(status, id);
    });
  }

  async function execute(id, steps, controller) {
    await defer();
    if (controller.signal.aborted) {
      stopRun(id, controller.signal.reason.code);
      return;
    }
    runStatus.run('running', id);
    for (const [position, prepared] of steps.entries()) {
      if (controller.signal.aborted) {
        stopRun(id, controller.signal.reason.code);
        return;
      }
      try {
        transaction(db, () => {
          checkWrite(prepared, id);
          stepStatus.run('running', null, id, position);
        });
      } catch (error) {
        if (!(error instanceof RunnerError)) throw error;
        stopRun(id, 'failed', position, error.message);
        return;
      }

      const deadline = new AbortController();
      const signal = AbortSignal.any([controller.signal, deadline.signal]);
      const timeout = setTimeout(() => deadline.abort(stepFailure('The step timed out.')), prepared.timeoutMs);
      try {
        let detail;
        if (prepared.request) detail = await executeApi(prepared, signal);
        else if (prepared.adapter) detail = await executeAdapter(prepared, signal, base.href);
        else detail = await executeBrowser(prepared, signal, authorizeTarget);
        signal.throwIfAborted();
        const result = safeText(detail);
        if (position === steps.length - 1) {
          transaction(db, () => {
            stepStatus.run('passed', result, id, position);
            runStatus.run('passed', id);
          });
        } else {
          stepStatus.run('passed', result, id, position);
        }
      } catch (error) {
        const reason = signal.aborted ? signal.reason : error;
        const status = reason?.code === 'cancelled' || reason?.code === 'interrupted' ? reason.code : 'failed';
        const detail = reason instanceof RunnerError ? reason.message : 'The step could not be completed.';
        if (prepared.writeKey) stopRun(id, 'unknown', position, `The write result is unknown. ${detail}`);
        else stopRun(id, status, position, detail);
        return;
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  function prepare(spec) {
    if (!isRecord(spec) || typeof spec.name !== 'string' || !spec.name.trim()
        || !Array.isArray(spec.steps) || spec.steps.length < 1 || spec.steps.length > 100) {
      throw invalid('A test needs a name and between 1 and 100 steps.');
    }
    if (spec.data !== undefined && !isRecord(spec.data)) throw invalid('Test data must be an object.');
    const data = transformJson(spec.data ?? {});
    return Array.from(spec.steps, (step) => prepareStep(transformJson(step, (value, field) => interpolate(value, field, data)), {
      base, adapters, allowWrites: allowWrites === true, authorizeTarget,
    }));
  }

  function validate(spec) {
    return { writes: prepare(spec).some(({ writeKey }) => writeKey !== null) };
  }

  function start(spec, track) {
    if (shutdown) throw new RunnerError('RUNNER_CLOSED', 'The runner is closed.');
    const steps = prepare(spec);
    const id = randomUUID();
    const identity = fingerprint([base.href, steps.map((step) => transformJson(step.identity))]);
    transaction(db, () => {
      if (duplicate.get(identity)) throw new RunnerError('DUPLICATE_RUN', 'This test is already in progress.');
      for (const prepared of steps) checkWrite(prepared, id);
      insertRun.run(id, safeText(spec.name.trim()), identity, new Date().toISOString());
      for (const [position, prepared] of steps.entries()) {
        insertStep.run(id, position, safeText(prepared.name), prepared.writeKey, prepared.operationKey);
      }
      for (const observer of observers) observer.queued?.(id);
      track?.(id);
    });

    const controller = new AbortController();
    const task = execute(id, steps, controller).catch(() => {
      try {
        transaction(db, () => recover(id));
      } catch {
        process.emitWarning('Unable to persist the interrupted test run.');
      }
    }).finally(() => {
      active.delete(id);
      for (const observer of observers) {
        try {
          observer.settled?.(id);
        } catch {
          process.emitWarning('Unable to record supplemental run evidence.');
        }
      }
    });
    active.set(id, { controller, task });
    return { id, status: 'queued' };
  }

  function reports(rows) {
    const runs = new Map();
    for (const row of rows) {
      if (!runs.has(row.id)) {
        const { id, name, status, createdAt } = row;
        runs.set(id, { id, name, status, steps: [], createdAt });
      }
      runs.get(row.id).steps.push({ status: row.stepStatus, name: row.stepName, detail: row.detail });
    }
    return [...runs.values()];
  }

  function list() {
    return reports(reportRows.iterate());
  }

  function get(id) {
    return reports(oneReport.iterate(id))[0];
  }

  function stop(id, code, message) {
    const current = active.get(id);
    if (!current || current.controller.signal.aborted) return false;
    current.controller.abort(new RunnerError(code, message));
    return true;
  }

  function cancel(id) {
    return stop(id, 'cancelled', 'Execution was cancelled.');
  }

  function interrupt(id) {
    return stop(id, 'interrupted', 'Execution was interrupted.');
  }

  function observe(observer) {
    observers.add(observer);
    return () => observers.delete(observer);
  }

  function close() {
    if (!shutdown) {
      const tasks = [...active.values()];
      shutdown = Promise.all(tasks.map(({ task }) => task)).then(() => undefined);
      for (const { controller } of tasks) {
        controller.abort(new RunnerError('interrupted', 'Execution stopped when the runner closed.'));
      }
    }
    return shutdown;
  }

  return { validate, start, list, get, cancel, interrupt, observe, close, wait: id => active.get(id)?.task };
}

module.exports = { createRunner };
