'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadSettings, sealCredentials } = require('./settings');

function problem(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}
function logs(db, redact) {
  db.exec(`CREATE TABLE IF NOT EXISTS operations (
    seq INTEGER PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL)`);
  const save = db.prepare('INSERT INTO operations(at,action,detail) VALUES(?,?,?)');
  function audit(action, detail = '') {
    const clean =
      typeof detail === 'object' && detail
        ? Object.entries(detail)
            .filter(
              ([k, v]) =>
                /^(?:id|runId|batchId|issueId|planId|count|status|version|stage|decision|result|code|revision|jobId|kind|mode|pageId|workflowId|sealId|sourceId|previous|passed|cases|position|actor)$/i.test(
                  k,
                ) && ['string', 'number', 'boolean'].includes(typeof v),
            )
            .map(([k, v]) => k + '=' + v)
            .join(' ')
        : String(detail);
    save.run(new Date().toISOString(), redact(String(action)).slice(0, 100), redact(clean).slice(0, 300));
  }
  function search({ query = '', before = Number.MAX_SAFE_INTEGER } = {}) {
    if (typeof query !== 'string' || query.length > 150 || !Number.isSafeInteger(before))
      problem('日志查询条件无效');
    return db
      .prepare(
        `SELECT * FROM operations WHERE seq<? AND instr(lower(action||' '||detail||' '||at),lower(?))>0 ORDER BY seq DESC LIMIT 100`,
      )
      .all(before, query.trim())
      .map((row) => ({ ...row, detail: redact(row.detail), action: redact(row.action) }));
  }
  return { audit, search };
}

function projects(base, open) {
  const catalog = new DatabaseSync(path.join(base.dataDir, 'projects.db'));
  catalog.exec(
    'CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL)',
  );
  const contexts = new Map(),
    changing = new Set();
  const lookup = catalog.prepare('SELECT * FROM projects WHERE id=?');
  const builtin = { id: 'default', revision: 1 };
  const get = (id) => (id === 'default' ? builtin : lookup.get(id));
  const fields = [
    'project',
    'environment',
    'targetUrl',
    'allowWrites',
    'aiEndpoint',
    'model',
    'jiraBase',
    'wikiBase',
    'jiraVersion',
    'timeoutMs',
  ];
  function normalize(input) {
    const value = {};
    for (const key of fields) {
      const field = input[key];
      if (field === undefined) continue;
      if (key === 'allowWrites') {
        if (typeof field !== 'boolean' || (field && !base.allowWrites)) problem('写入需要先在服务端启用');
      } else if (['timeoutMs', 'jiraVersion'].includes(key)) {
        if (!Number.isInteger(field)) problem('版本和超时必须为整数');
      } else if (
        typeof field !== 'string' ||
        field.length > 2048 ||
        base.redact(field) !== field ||
        /[\r\n\0]/.test(field)
      )
        problem('项目字段无效或含敏感值');
      value[key] = typeof field === 'string' ? field.trim() : field;
    }
    if (!value.project || value.project.length > 80 || !value.environment || value.environment.length > 80)
      problem('项目名称与环境须为 1 到 80 个字符');
    if ([value.targetUrl, value.aiEndpoint, value.wikiBase, value.jiraBase].some((v) => v && /[?#]/.test(v)))
      problem('地址不能携带查询参数或片段');
    return value;
  }
  function settingsFor(row) {
    if (row.id === 'default') return base;
    const c = JSON.parse(row.config),
      dir = path.join(base.dataDir, 'projects', row.id);
    // Each group owns its credentials. Never forward the default project's tokens to a new address.
    const privateEnv = {};
    for (const key of ['AI_API_KEY', 'JIRA_USERNAME', 'JIRA_TOKEN', 'WIKI_USERNAME', 'WIKI_TOKEN']) {
      const suffix = row.id.replaceAll('-', '_').toUpperCase() + '_' + key;
      const value = process.env['TOTO_GROUP_' + suffix] ?? process.env['TURTINO_GROUP_' + suffix] ?? process.env['LUMINA_GROUP_' + suffix];
      if (value) privateEnv['TOTO_' + key] = value;
    }
    const options = loadSettings({
      root: dir,
      env: {
        ...privateEnv,
        TOTO_CREDENTIALS_FILE: 'var/credentials.dpapi',
        TOTO_DATA_DIR: dir,
        TOTO_HOST: base.host,
        TOTO_PORT: String(base.port),
        TOTO_UI_PORT: String(base.uiPort),
        TOTO_PROJECT: c.project,
        TOTO_ENVIRONMENT: c.environment,
        TOTO_TARGET_URL: c.targetUrl || '',
        TOTO_ALLOW_WRITES: String(base.allowWrites && !!c.allowWrites),
        TOTO_AI_ENDPOINT: c.aiEndpoint || '',
        TOTO_AI_MODEL: c.model || '',
        TOTO_JIRA_BASE_URL: c.jiraBase || '',
        TOTO_WIKI_BASE_URL: c.wikiBase || '',
        TOTO_JIRA_API_VERSION: String(c.jiraVersion ?? 3),
        TOTO_INTEGRATION_TIMEOUT_MS: String(c.timeoutMs ?? 10000),
      },
    });
    return options;
  }
  function list() {
    return {
      canWrite: base.allowWrites,
      canSeal: process.platform === 'win32',
      groups: [
        {
          id: 'default',
          revision: 1,
          project: base.publicConfig.project,
          environment: base.publicConfig.environment,
        },
        ...catalog
          .prepare('SELECT * FROM projects ORDER BY rowid')
          .all()
          .map((row) => {
            const c = JSON.parse(row.config);
            return { id: row.id, revision: row.revision, project: c.project, environment: c.environment };
          }),
      ],
    };
  }
  function context(id) {
    if (changing.has(id)) problem('项目正在切换配置，请稍后刷新', 409);
    if (contexts.has(id)) return contexts.get(id);
    const row = get(id);
    if (!row) problem('项目不存在，请重新选择', 404);
    const ctx = open(settingsFor(row), row);
    contexts.set(id, ctx);
    return ctx;
  }
  async function manage(ctx, action, input) {
    const id = ctx.id;
    if (action === 'list') return list();
    if (action === 'config')
      return id === 'default'
        ? { ...builtin, readOnly: true }
        : { id, revision: ctx.revision, ...JSON.parse(get(id).config) };
    if (!['create', 'update', 'credentials'].includes(action)) problem('未知项目操作');
    if (action !== 'create' && (id === 'default' || input.id !== id || ctx.revision !== input.revision))
      problem('当前配置不可修改或版本已变化', 409);
    const sealing = action === 'credentials';
    const config = sealing ? JSON.parse(get(id).config) : normalize(input);
    const row = {
      id: action === 'create' ? randomUUID() : id,
      revision: action === 'create' ? 1 : ctx.revision + 1,
      config: JSON.stringify(config),
    };
    if (
      list().groups.some(
        (g) => g.id !== row.id && g.project === config.project && g.environment === config.environment,
      )
    )
      problem('项目和环境组合已存在', 409);
    let next = settingsFor(row);
    if (next.redact(row.config) !== row.config) problem('配置中不能填写凭据');
    if (action === 'create') {
      catalog.prepare('INSERT INTO projects VALUES(?,?,?)').run(row.id, 1, row.config);
      ctx.audit('project.create', { id: row.id });
    } else {
      const old = JSON.parse(get(id).config);
      for (const [key, kind] of [
        ['aiEndpoint', 'ai'],
        ['jiraBase', 'jira'],
        ['wikiBase', 'wiki'],
      ]) {
        if (
          (old[key] || '') !== (config[key] || '') &&
          (next.integrations[kind].token || next.integrations[kind].username)
        )
          problem('请先在项目数据目录移除对应凭据并重启，或新建项目');
      }
      if (ctx.pending > 1 || ctx.busy()) problem('仍有活动任务，请结束后修改配置', 409);
      changing.add(id);
      try {
        if (sealing) {
          const credentials = input.credentials;
          if (
            !credentials ||
            typeof credentials !== 'object' ||
            Array.isArray(credentials) ||
            !Object.values(credentials).some((v) => typeof v === 'string' && v.trim())
          )
            problem('请提供有效凭据');
          if (
            Object.values(credentials).some(
              (v) => typeof v !== 'string' || v.length > 4096 || /[\r\n\0]/.test(v) || row.config.includes(v),
            )
          )
            problem('凭据无效或与公开配置重复');
          sealCredentials({
            root: next.dataDir,
            env: {},
            input: credentials,
            argv: ['--credentials-file', 'var/credentials.dpapi'],
          });
          next = settingsFor(row);
        }
        ctx.audit(sealing ? 'project.credentials' : 'project.update', { revision: row.revision });
        await ctx.close();
        contexts.delete(id);
        const replacement = open(next, row);
        try {
          catalog
            .prepare('UPDATE projects SET revision=?,config=? WHERE id=?')
            .run(row.revision, row.config, id);
        } catch (error) {
          await replacement.close();
          throw error;
        }
        contexts.set(id, replacement);
      } finally {
        changing.delete(id);
      }
    }
    return { id: row.id, revision: row.revision };
  }
  async function close() {
    try {
      const results = await Promise.allSettled([...contexts.values()].map((c) => c.close()));
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      catalog.close();
    }
  }
  return { context, manage, close };
}
module.exports = { projects, logs, problem };
