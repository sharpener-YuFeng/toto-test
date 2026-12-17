'use strict';
const { loadSettings } = require('./core/settings');
const { start } = require('./server');

async function cli(argv, env = process.env) {
  const [command, ...args] = argv;
  const settings = loadSettings({ argv: args, env });
  if (!['127.0.0.1', 'localhost', '::1'].includes(settings.host)) throw new Error('仅允许本机工作台');
  const origin = 'http://' + (settings.host === '::1' ? '[::1]' : settings.host) + ':' + settings.port;
  function option(key) {
    const i = args.indexOf('--' + key);
    if (i < 0 || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('缺少 --' + key);
    return args[i + 1];
  }
  const group = args.includes('--group') ? option('group') : 'default';
  const headers = { 'content-type': 'application/json', 'x-toto-group': group };
  async function api(route, data) {
    const result = await fetch(origin + '/api/' + route, {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(125000),
      headers,
      body: JSON.stringify(data),
    });
    const value = await result.json();
    if (!result.ok) throw new Error(value.error || '请求失败');
    return value;
  }
  if (command === 'db:init') {
    const service = await start(settings);
    try {
      return await api('storage');
    } finally {
      await service.close();
    }
  }
  if (group !== 'default') headers['x-toto-revision'] = String((await api('state')).config.groupRevision);
  if (command === 'projects') return api('projects', { action: 'list' });
  if (command === 'import-catalog')
    return api(
      'catalog',
      JSON.parse(
        require('node:fs')
          .readFileSync(option('input'), 'utf8')
          .replace(/^\uFEFF/, ''),
      ),
    );
  if (command === 'export-catalog')
    return { cases: (await api('state')).cases.map(({ _revision, ...spec }) => spec) };
  if (command === 'logs')
    return api('logs', {
      action: 'search',
      input: { query: args.includes('--query') ? option('query') : '' },
    });
  if (['batch', 'knowledge', 'review'].includes(command)) {
    const input = args.includes('--input')
      ? JSON.parse(
          require('node:fs')
            .readFileSync(option('input'), 'utf8')
            .replace(/^\uFEFF/, ''),
        )
      : {};
    return api(command, { action: option('action'), input });
  }
  if (command === 'status') {
    const { config, cases, runs } = await api('state');
    return {
      config,
      cases: cases.map(({ name, _revision }) => ({ name, _revision })),
      runs: runs.length,
      plans: await api('plans'),
    };
  }
  if (command === 'plan') {
    const name = option('name');
    const item = (await api('state')).cases.find((c) => c.name === name);
    if (!item) throw new Error('找不到用例');
    return api('plan', { name, _revision: item._revision });
  }
  if (command === 'approve') {
    const decision = args.includes('--reject')
      ? 'reject'
      : args.includes('--decision')
        ? option('decision')
        : 'approve';
    return api('approve', { id: option('plan-id'), by: option('by'), decision });
  }
  if (command === 'run') return api('execute', { id: option('plan-id') });
  if (command === 'report') {
    const id = option('run-id');
    const run = (await api('state')).runs.find((r) => r.id === id);
    if (!run) throw new Error('找不到报告');
    return run;
  }
  if (command === 'cancel') return api('cancel', { id: option('run-id') });
  if (command === 'storage:inventory') return api('inventory');
  if (command === 'storage:check') return api('storage');
  if (command.startsWith('wiki:')) {
    const action = command.slice(5).replace('check-links', 'checkLinks');
    const input =
      action === 'search' ? option('query') : ['read', 'sync'].includes(action) ? option('id') : '';
    return api('wiki', { action, input });
  }
  throw new Error('未知命令，请参阅 README');
}
module.exports = { cli };
if (require.main === module) {
  cli(process.argv.slice(2))
    .then((value) => {
      console.log(JSON.stringify(value, null, 2));
      if (
        value.integrity &&
        (value.integrity !== 'ok' ||
          value.foreignKeyErrors ||
          value.invalidSeals?.length ||
          value.invalidAttachments?.length)
      )
        process.exitCode = 1;
    })
    .catch((error) => {
      console.error(
        error.cause?.code === 'ECONNREFUSED'
          ? '服务未启动，请先运行 npm start'
          : error.code && error.code !== 'INVALID_CONFIGURATION'
            ? '命令未完成，请检查服务和配置。'
            : error.message,
      );
      process.exitCode = 1;
    });
}
