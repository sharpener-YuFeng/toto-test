'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { loadSettings } = require('./core/settings');
const { integrate } = require('./core/integrations');
const { createRunner } = require('./core/runner');
const { createPlans } = require('./core/plans');
const { createWiki } = require('./core/wiki');
const { projects, logs, problem } = require('./core/projects');
const { createBatch } = require('./core/batch');
const { createKnowledge } = require('./core/knowledge');
const { createReview } = require('./core/review');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const demo = [
  {
    name: 'API · 商品查询',
    data: {},
    steps: [{ type: 'api', path: '/demo/api', expectStatus: 200, contains: 'Toto' }],
  },
  {
    name: '浏览器 · 首页标题',
    data: {},
    steps: [{ type: 'browser', path: '/demo', selector: 'h1', contains: 'Toto' }],
  },
];
const json = (res, value, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) problem('请求超过 2 MiB，请缩小输入。', 413);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
function validate(value, settings) {
  if (
    !value ||
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.length > 200 ||
    !Array.isArray(value.steps) ||
    !value.steps.length ||
    value.steps.length > 100 ||
    value.steps.some((step) => !step || typeof step.type !== 'string')
  )
    throw new Error('Invalid case');
  const encoded = JSON.stringify(value);
  if (
    /"(?:password|authorization|cookie|token|api[_-]?key|secret|access[_-]?token|x-api-key|proxy-authorization|set-cookie)"\s*:/i.test(
      encoded,
    ) ||
    /[?&](?:token|password|access_token|api[_-]?key)=/i.test(encoded) ||
    settings.redact(encoded) !== encoded
  )
    throw Object.assign(new Error('请移除用例中的凭据'), { code: 'PRIVATE_INPUT' });
  return encoded;
}

async function start(settings = loadSettings({ root, argv: process.argv.slice(2), env: process.env })) {
  const { host, port, uiPort, dataDir, allowWrites, redact } = settings;
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('仅支持本机监听');
  const address = host === '::1' ? '[::1]' : host;
  const servers = [];
  const pending = new Set();
  let groups,
    lease,
    closing,
    ready = false;
  const close = () =>
    (closing ||= (async () => {
      ready = false;
      const stopped = servers.map(
        (server) =>
          new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          }),
      );
      await Promise.all(stopped);
      await Promise.allSettled([...pending]);
      try {
        await groups?.close();
      } finally {
        lease?.close();
      }
    })());
  try {
    const assets = new Map();
    const dir = path.join(root, 'dashboard', 'public');
    for (const [file, type] of [
      ['index.html', 'text/html'],
      ['style.css', 'text/css'],
      ['toto.svg', 'image/svg+xml'],
      ...['app', 'projects', 'batch', 'knowledge', 'review'].map((name) => [name + '.js', 'text/javascript']),
    ]) {
      assets.set('/' + file, { type, file: path.join(dir, file) });
    }
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // A process-lifetime transaction prevents two runners recovering each other's active writes.
    lease = new DatabaseSync(path.join(dataDir, 'lease.db'));
    lease.exec('BEGIN EXCLUSIVE');
    const local = path.join(root, 'adapters', 'local.cjs');
    const adapterHash = fs.existsSync(local)
      ? createHash('sha256').update(fs.readFileSync(local)).digest('hex')
      : '';
    if (adapterHash) delete require.cache[require.resolve(local)];
    const adapters = adapterHash ? require(local) : {};
    groups = projects(settings, (settings, { id, revision }) => {
      const { dataDir, allowWrites, redact } = settings;
      const baseUrl = settings.targetUrl || 'http://' + address + ':' + port;
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      let childLease, db;
      try {
        if (id !== 'default') {
          childLease = new DatabaseSync(path.join(dataDir, 'lease.db'));
          childLease.exec('BEGIN EXCLUSIVE');
        }
        const legacy = ['turtino.db','lumina.db'].map(file=>path.join(dataDir,file)).find(file=>fs.existsSync(file));
        const current = path.join(dataDir,'toto.db');
        db = new DatabaseSync(!fs.existsSync(current) && legacy ? legacy : current);
        const { audit, search } = logs(db, redact);
        const authorizeTarget = (url) => {
          if (!settings.targetUrl) return url.pathname === '/demo' || url.pathname.startsWith('/demo/');
          return !(
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
            [port, uiPort].includes(Number(url.port || (url.protocol === 'https:' ? 443 : 80)))
          );
        };
        const runner = createRunner({ db, baseUrl, allowWrites, redact, adapters, authorizeTarget });
        runner.observe({
          queued: (runId) => audit('run.queued', { runId }),
          settled: (runId) => audit('run.finished', { runId, status: runner.get(runId)?.status }),
        });
        const plans = createPlans(db, settings, runner, baseUrl, validate, adapterHash);
        const wiki = createWiki(db, settings);
        const config = {
          ...settings.publicConfig,
          targetOrigin: new URL(baseUrl).origin,
          groupId: id,
          groupRevision: revision,
        };
        const changeCounter = db.prepare('SELECT total_changes() AS n');
        let previousVersion, stateSnapshot;
        for (const spec of demo) {
          const previous=['Lumina','Turtino'].map(name=>JSON.stringify(spec).replace('"Toto"',JSON.stringify(name)));
          db.prepare('UPDATE cases SET spec=?, revision=revision+1 WHERE name=? AND spec IN (?,?)')
            .run(JSON.stringify(spec),spec.name,...previous);
          db.prepare('INSERT OR IGNORE INTO cases(name,spec) VALUES (?,?)').run(
            spec.name,
            JSON.stringify(spec),
          );
        }
        const dependencies = {
          db,
          settings,
          runner,
          plans,
          validate,
          integrate,
          audit,
          wiki,
          baseUrl,
          adapterHash,
        };
        const modules = {
          batch: createBatch(dependencies),
          review: createReview(dependencies),
          knowledge: createKnowledge(dependencies),
        };
        const services = Object.values(modules);
        audit('project.open', { revision });
        return {
          db,
          runner,
          plans,
          wiki,
          modules,
          settings,
          config,
          id,
          revision,
          audit,
          search,
          pending: 0,
          busy: () =>
            services.some((s) => s.busy()) ||
            !!db.prepare("SELECT 1 FROM public_test_runs WHERE status IN ('queued','running') LIMIT 1").get(),
          snapshot() {
            const version = changeCounter.get().n;
            if (previousVersion !== version) {
              stateSnapshot = JSON.stringify({ config, cases: plans.cases(), runs: runner.list() });
              previousVersion = version;
            }
            return stateSnapshot;
          },
          async close() {
            const results = await Promise.allSettled(services.map((service) => service.close()));
            try {
              await runner.close();
              audit('project.close');
            } finally {
              db.close();
              childLease?.close();
            }
            const failed = results.find((r) => r.status === 'rejected');
            if (failed) throw failed.reason;
          },
        };
      } catch (error) {
        db?.close();
        childLease?.close();
        throw error;
      }
    });
    const primary = groups.context('default');

    async function handle(req, res) {
      if (!ready) return json(res, { error: '服务正在启动或关闭' }, 503);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
      );
      const authority = address + ':' + req.socket.localPort;
      if (
        req.headers.host !== authority ||
        (req.headers.origin && req.headers.origin !== 'http://' + authority) ||
        req.headers['sec-fetch-site'] === 'cross-site'
      )
        return json(res, { error: '来源不允许' }, 403);
      const route = req.url.split('?')[0];
      const ctx = route.startsWith('/api/')
        ? groups.context(req.headers['x-toto-group'] ?? req.headers['x-turtino-group'] ?? req.headers['x-lumina-group'] ?? 'default')
        : primary;
      const { db, runner, plans, wiki, settings, modules } = ctx;
      req.redact = settings.redact;
      if (req.method === 'GET') {
        if (route === '/demo/api')
          return json(res, { name: 'Toto', items: [{ id: 1, name: 'Notebook', price: 12 }] });
        if (route === '/demo') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><title>Toto</title><h1>Toto Shop</h1><p>Notebook · $12</p>');
        }
        if (route === '/api/state') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(ctx.snapshot());
        }
        if (route === '/api/plans') return json(res, plans.list());
        if (route === '/api/storage' || route === '/api/inventory') {
          const counts = {};
          for (const [key, table] of Object.entries({
            cases: 'cases',
            runs: 'public_test_runs',
            plans: 'plans',
            batches: 'batch_jobs',
            seals: 'batch_seals',
            workflows: 'review_workflows',
            pages: 'wiki_pages',
            attachments: 'wiki_attachments',
            logs: 'operations',
          })) {
            counts[key] = db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
          }
          counts.cachedBytes = db
            .prepare('SELECT coalesce(sum(length(content)),0) AS n FROM wiki_attachments')
            .get().n;
          counts.unknown = db
            .prepare("SELECT COUNT(*) AS n FROM public_test_runs WHERE status='unknown'")
            .get().n;
          if (route === '/api/inventory') return json(res, counts);
          const invalidSeals = [],
            invalidAttachments = [];
          for (const row of db.prepare('SELECT id,body,digest FROM batch_seals').iterate()) {
            if (createHash('sha256').update(row.body).digest('hex') !== row.digest) invalidSeals.push(row.id);
          }
          for (const row of db
            .prepare('SELECT id,content,sha256 FROM wiki_attachments WHERE content IS NOT NULL')
            .iterate()) {
            if (createHash('sha256').update(row.content).digest('hex') !== row.sha256)
              invalidAttachments.push(row.id);
          }
          return json(res, {
            ...counts,
            invalidSeals,
            invalidAttachments,
            integrity: db.prepare('PRAGMA quick_check').get().quick_check,
            foreignKeyErrors: db.prepare('PRAGMA foreign_key_check').all().length,
          });
        }
        const asset = assets.get(route === '/' ? '/index.html' : route);
        if (asset) {
          asset.data ??= fs.readFileSync(asset.file);
          res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
          return res.end(asset.data);
        }
      }
      if (req.method === 'POST') {
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
          return json(res, { error: '需要 JSON' }, 415);
        ctx.pending++;
        let event = route.slice(5);
        try {
          const input = await body(req);
          if (!ready) problem('服务正在关闭', 503);
          if (!input || typeof input !== 'object' || Array.isArray(input)) problem('需要 JSON 对象');
          if (ctx.id !== 'default' && (req.headers['x-toto-revision']??req.headers['x-turtino-revision']??req.headers['x-lumina-revision']) !== String(ctx.revision))
            problem('项目配置已变化，请刷新页面。', 409);
          const name = route.slice(5);
          if (route === '/api/logs') return json(res, ctx.search(input.input));
          if (Object.hasOwn(modules, name) || route === '/api/projects') {
            const { action, input: args = {} } = input;
            if (typeof action !== 'string' || !args || typeof args !== 'object' || Array.isArray(args))
              problem('模块参数无效');
            event = name + '.' + action;
            const result =
              name === 'projects'
                ? await groups.manage(ctx, action, args)
                : await modules[name].call(action, args);
            return json(res, result);
          }
          if (['/api/execute', '/api/approve'].includes(route) && modules.batch.ownsPlan(input.id))
            problem('批次计划请从全量测试入口处理。', 409);
          if (
            route === '/api/wiki' &&
            ['sync', 'read', 'search', 'reindex', 'checkLinks'].includes(input.action)
          ) {
            return json(res, await wiki[input.action](input.input));
          }
          if (['/api/plan', '/api/approve', '/api/execute'].includes(route)) {
            const result = plans[name](input);
            ctx.audit('plan.' + name, {
              planId: input.id ?? result.id,
              actor: result.actor,
              status: result.status,
              runId: name === 'execute' ? result.id : undefined,
            });
            return json(res, result, name === 'execute' ? 202 : 200);
          }
          if (route === '/api/integrate')
            return json(res, await integrate(settings, input.kind, input.input));
          if (route === '/api/cancel') return json(res, { cancelled: runner.cancel(input.id) });
          if (route === '/api/case') return json(res, plans.save(input));
          if (route === '/api/catalog') return json(res, plans.importCatalog(input));
          if (route === '/api/run') {
            validate(input, settings);
            if (runner.validate(input).writes)
              return json(res, { error: '写入用例必须先保存、创建计划并审批。' }, 403);
            return json(res, runner.start(input), 202);
          }
        } finally {
          ctx.pending--;
          const polling = /\.(?:list\w*|get|status|config|issueList|issueGet|pages|attachments)$/.test(event);
          if (
            ctx.db.isOpen &&
            event !== 'logs' &&
            (!polling || !res.writableEnded) &&
            /^[a-zA-Z.]{1,60}$/.test(event)
          ) {
            ctx.audit('http.' + event, { status: res.writableEnded ? res.statusCode : 'failed' });
          }
        }
      }
      json(res, { error: '接口不存在' }, 404);
    }
    for (const listenPort of [port, uiPort]) {
      const server = http.createServer((req, res) => {
        const task = handle(req, res)
          .catch((error) => {
            if (res.destroyed || res.headersSent) return;
            const codes = {
              WRITE_DISABLED: 403,
              DUPLICATE_RUN: 409,
              UNKNOWN_WRITE: 409,
              RUNNER_CLOSED: 409,
              CASE_CONFLICT: 409,
              PLAN_CONFLICT: 409,
              WIKI_PAGE_NOT_FOUND: 404,
            };
            const safe =
              Object.hasOwn(codes, error.code) ||
              /^(?:INTEGRATION_|INVALID_INTEGRATION_INPUT|INVALID_TEST_SPEC|PRIVATE_INPUT|WIKI_)/.test(
                error.code,
              );
            const status = [400, 403, 404, 409, 413, 422, 429, 503].includes(error.status)
              ? error.status
              : undefined;
            json(
              res,
              {
                error:
                  safe || status || error.code === 'INVALID_CONFIGURATION'
                    ? (req.redact || redact)(error.message)
                    : '请求失败，请检查输入、配置及服务状态',
              },
              codes[error.code] ?? status ?? 400,
            );
          })
          .finally(() => pending.delete(task));
        pending.add(task);
      });
      servers.push(server);
      server.listen(listenPort, host);
      await once(server, 'listening');
    }
    ready = true;
    return { close, runner: primary.runner };
  } catch (error) {
    await close();
    throw error;
  }
}
module.exports = { start, demo };
if (require.main === module) {
  (async () => {
    const settings = loadSettings({ root, argv: process.argv.slice(2), env: process.env });
    const service = await start(settings);
    console.log(
      'Toto http://' + (settings.host === '::1' ? '[::1]' : settings.host) + ':' + settings.uiPort,
    );
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close());
  })().catch((error) => {
    console.error(
      error.code === 'INVALID_CONFIGURATION'
        ? error.message
        : error.code === 'EADDRINUSE'
          ? '端口已占用，请调整 port 或 uiPort'
          : '启动失败，请检查本机监听地址、数据目录权限及是否已有实例运行。' + (error.code || ''),
    );
    process.exitCode = 1;
  });
}
