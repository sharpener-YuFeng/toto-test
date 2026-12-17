'use strict';

const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');
const defaults = require('../../config/default.json');

const APP_ROOT = path.resolve(__dirname, '../..');
const SECRET_NAMES = [
  'TOTO_AI_API_KEY',
  'TOTO_JIRA_USERNAME',
  'TOTO_JIRA_TOKEN',
  'TOTO_WIKI_USERNAME',
  'TOTO_WIKI_TOKEN',
];
const CLI_FLAGS = new Map([
  ['host', 'TOTO_HOST'],
  ['port', 'TOTO_PORT'],
  ['ui-port', 'TOTO_UI_PORT'],
  ['project', 'TOTO_PROJECT'],
  ['environment', 'TOTO_ENVIRONMENT'],
  ['data-dir', 'TOTO_DATA_DIR'],
  ['allow-writes', 'TOTO_ALLOW_WRITES'],
  ['target-url', 'TOTO_TARGET_URL'],
  ['config', 'TOTO_CONFIG'],
  ['credentials-file', 'TOTO_CREDENTIALS_FILE'],
  ['integration-timeout-ms', 'TOTO_INTEGRATION_TIMEOUT_MS'],
  ['ai-endpoint', 'TOTO_AI_ENDPOINT'],
  ['ai-model', 'TOTO_AI_MODEL'],
  ['jira-base-url', 'TOTO_JIRA_BASE_URL'],
  ['jira-api-version', 'TOTO_JIRA_API_VERSION'],
  ['wiki-base-url', 'TOTO_WIKI_BASE_URL'],
]);
const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  '  $stream = [Console]::OpenStandardInput()',
  '  $memory = New-Object System.IO.MemoryStream',
  '  $stream.CopyTo($memory)',
  '  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
  '  $inputBytes = $memory.ToArray()',
  '  $result = [System.Security.Cryptography.ProtectedData]::{operation}($inputBytes, $null, $scope)',
  '  [Console]::OpenStandardOutput().Write($result, 0, $result.Length)',
  '  exit 0',
  '} catch { exit 31 }',
].join('\n');
const SECRET_FIELD = /^(?:credentials|username|password|authorization|api[_-]?key|access[_-]?token|token|secret|cookie)$/i;

function configurationError(message) {
  return Object.assign(new Error(message), { code: 'INVALID_CONFIGURATION' });
}

function readOptional(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw configurationError(`无法读取${label}。`);
  }
}

function parseObject(text, label) {
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw configurationError(`${label}必须是有效的 JSON 对象。`);
  }
  return object(value, label);
}

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw configurationError(`${label}必须是 JSON 对象。`);
  }
  return value;
}

function parseFlags(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--') break;
    if (!argument.startsWith('--')) continue;
    if (argument === '--no-allow-writes') {
      flags.TOTO_ALLOW_WRITES = false;
      continue;
    }
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator === -1 ? undefined : separator);
    const key = CLI_FLAGS.get(name);
    if (!key) continue;
    if (separator !== -1) {
      flags[key] = argument.slice(separator + 1);
      continue;
    }
    const next = argv[index + 1];
    if (key === 'TOTO_ALLOW_WRITES' && (!next || next.startsWith('--'))) {
      flags[key] = true;
      continue;
    }
    if (!next || next.startsWith('--')) throw configurationError(`选项 --${name} 缺少取值。`);
    flags[key] = next;
    index += 1;
  }
  return flags;
}

function aliases(values) {
  const result={};
  for(const [key,value] of Object.entries(values)){
    const name=key.replace(/^(?:LUMINA|TURTINO)_/,'TOTO_');
    if(name===key||!Object.hasOwn(values,name))result[name]=value;
  }
  return result;
}
function readEnv(root, env) {
  const fileEnv = readOptional(path.join(root, '.env'), ' .env 文件');
  try {
    return { ...aliases(parseEnv(fileEnv ?? '')), ...aliases(env) };
  } catch {
    throw configurationError('无法解析 .env 文件。');
  }
}

function validText(value, label, allowEmpty = false) {
  if (typeof value !== 'string' || /[\u0000-\u001F\u007F]/u.test(value)) {
    throw configurationError(`${label}必须是单行文本。`);
  }
  const text = value.trim();
  if (!text && !allowEmpty) throw configurationError(`${label}不能为空。`);
  return text;
}

function validInteger(value, label, upper) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 1 || number > upper) {
    throw configurationError(`${label}必须是 1 到 ${upper} 之间的整数。`);
  }
  return number;
}

function validBoolean(value, label) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' || typeof value === 'number') {
    if (/^(?:true|1)$/i.test(String(value))) return true;
    if (/^(?:false|0)$/i.test(String(value))) return false;
  }
  throw configurationError(`${label}必须是 true 或 false。`);
}

function validUrl(value, label, { integration = false, allowQuery = false } = {}) {
  const text = validText(value, label, true);
  if (!text) return '';
  let url;
  try {
    if (!/^https?:\/\/[^/?#\\\s]+/i.test(text) || text.includes('\\')) throw new Error();
    url = new URL(text);
  } catch {
    throw configurationError(`${label}必须是有效的 HTTP(S) 地址。`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const acceptsHttp = !integration || loopback;
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || !acceptsHttp)) {
    throw configurationError(`${label}的协议不受支持。`);
  }
  const authority = text.split(/[/?#]/, 3)[2];
  if (authority.includes('@') || text.includes('#') || (!allowQuery && text.includes('?'))) {
    throw configurationError(`${label}不能包含认证信息、片段或未支持的查询参数。`);
  }
  if ([...url.searchParams.keys()].some((key) => SECRET_FIELD.test(key))) {
    throw configurationError(`${label}的查询参数不能包含凭据。`);
  }
  return url.href;
}

function dpapi(operation, input) {
  if (process.platform !== 'win32') {
    throw configurationError('DPAPI 凭据文件仅适用于 Windows。请使用环境变量提供凭据。');
  }
  let result;
  try {
    result = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      DPAPI_SCRIPT.replace('{operation}', operation),
    ], { input, maxBuffer: 1024 * 1024, timeout: process.env.GITHUB_ACTIONS === 'true' ? 45000 : 15000, windowsHide: true });
  } catch {
    throw configurationError('Windows DPAPI 凭据操作失败。');
  }
  if (result.error || result.status !== 0 || !result.stdout?.length) {
    throw configurationError('Windows DPAPI 凭据操作失败。');
  }
  return result.stdout;
}

function knownSecrets(value) {
  value=aliases(value);
  const secrets = {};
  for (const name of SECRET_NAMES) {
    if (!Object.hasOwn(value, name)) continue;
    const secret = validText(value[name], name, true);
    if (secret.length > 4096) throw configurationError(`${name}超出凭据长度限制。`);
    secrets[name] = secret;
  }
  return secrets;
}

function credentialsPath(root, value) {
  return path.resolve(root, validText(value, '凭据文件路径'));
}

function readSealedCredentials(file) {
  if (process.platform !== 'win32') return {};
  const data = readOptional(file, ' DPAPI 凭据文件');
  if (data === undefined) return {};
  const encoded = data.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 1024 * 1024) {
    throw configurationError('DPAPI 凭据文件格式无效。');
  }
  const plaintext = dpapi('Unprotect', Buffer.from(encoded, 'base64'));
  try {
    return knownSecrets(parseObject(plaintext.toString('utf8'), 'DPAPI 凭据'));
  } finally {
    plaintext.fill(0);
  }
}

function makeRedactor(secrets, integrations) {
  const variants = new Set();
  for (const secret of Object.values(secrets)) {
    if (!secret) continue;
    variants.add(secret);
    try {
      const urlEncoded = encodeURIComponent(secret);
      variants.add(urlEncoded);
      variants.add(urlEncoded.replace(/%[A-F0-9]{2}/g, (part) => part.toLowerCase()));
      variants.add(new URLSearchParams({ value: secret }).toString().slice('value='.length));
    } catch {
      // Retain the literal value if it contains an unpaired surrogate.
    }
    variants.add(JSON.stringify(secret).slice(1, -1));
  }
  for (const integration of Object.values(integrations)) {
    if (integration.username && integration.token) {
      variants.add(Buffer.from(`${integration.username}:${integration.token}`).toString('base64'));
    }
  }
  const patterns = [...variants].sort((a, b) => b.length - a.length).map((value) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const matcher = patterns.length ? new RegExp(patterns.join('|'), 'g') : null;
  return (value) => {
    const text = String(value);
    return matcher ? text.replace(matcher, '[REDACTED]') : text;
  };
}

function readLayers(root, argv, env) {
  const flags = parseFlags(argv);
  const environment = readEnv(root, env);
  const suppliedConfig = flags.TOTO_CONFIG ?? environment.TOTO_CONFIG;
  const configFile = suppliedConfig === undefined
    ? path.join(root, 'config', 'local.json')
    : path.resolve(root, validText(suppliedConfig, '本地配置路径'));
  const localContents = readOptional(configFile, '本地配置文件');
  if (localContents === undefined && suppliedConfig !== undefined) {
    throw configurationError('指定的本地配置文件不存在。');
  }
  const local = parseObject(localContents ?? '{}', '本地配置');
  const defaultContents = readOptional(path.join(root, 'config', 'default.json'), '默认配置模板');
  const template = defaultContents === undefined ? defaults : parseObject(defaultContents, '默认配置模板');
  const setting = (name, localValue, templateValue, fallbackValue) =>
    flags[name] ?? environment[name] ?? localValue ?? templateValue ?? fallbackValue;
  const value = (key, name) => setting(name, local[key], template[key], defaults[key]);
  return { environment, local, template, setting, value };
}

function rejectPlaintext(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, field] of Object.entries(value)) {
    if (SECRET_FIELD.test(key) || SECRET_NAMES.includes(key.toUpperCase().replace(/^(?:LUMINA|TURTINO)_/,'TOTO_'))) {
      throw configurationError('JSON 配置禁止存放凭据，请使用系统环境变量或 DPAPI。');
    }
    rejectPlaintext(field);
  }
}

function loadSettings({ root = APP_ROOT, argv = [], env = process.env } = {}) {
  root = path.resolve(root);
  const { environment, local, template, setting, value } = readLayers(root, argv, env);
  rejectPlaintext(local);
  rejectPlaintext(template);
  const credentialsFile = credentialsPath(root, value('credentialsFile', 'TOTO_CREDENTIALS_FILE'));
  const fallback = knownSecrets(environment);
  const secrets = { ...fallback, ...readSealedCredentials(credentialsFile) };

  const localIntegrations = object(local.integrations ?? {}, '本地 integrations 配置');
  const defaultIntegrations = object(template.integrations ?? {}, '默认 integrations 配置');
  const timeoutMs = validInteger(setting('TOTO_INTEGRATION_TIMEOUT_MS',
    localIntegrations.timeoutMs, defaultIntegrations.timeoutMs, defaults.integrations.timeoutMs), '集成超时', 120000);
  const integrationValue = (kind, key, name) => setting(name,
    object(localIntegrations[kind] ?? {}, `本地 ${kind} 配置`)[key],
    object(defaultIntegrations[kind] ?? {}, `默认 ${kind} 配置`)[key], '');

  const endpoint = validUrl(integrationValue('ai', 'endpoint', 'TOTO_AI_ENDPOINT'), 'AI 地址',
    { integration: true, allowQuery: true });
  const model = validText(integrationValue('ai', 'model', 'TOTO_AI_MODEL'), 'AI 模型', true);
  const ai = { endpoint, model, configured: Boolean(endpoint && model) };
  Object.defineProperty(ai, 'token', { value: secrets.TOTO_AI_API_KEY ?? '' });
  const integrations = { ai };
  for (const kind of ['jira', 'wiki']) {
    const prefix = `TOTO_${kind.toUpperCase()}`;
    const baseUrl = validUrl(integrationValue(kind, 'baseUrl', `${prefix}_BASE_URL`), `${kind} 地址`,
      { integration: true });
    const token = secrets[`${prefix}_TOKEN`] ?? '';
    const username = secrets[`${prefix}_USERNAME`] ?? '';
    if (username.includes(':')) throw configurationError(`${kind} 用户名不能包含冒号。`);
    const options = { baseUrl, configured: Boolean(baseUrl && (!username || token)) };
    if (kind === 'jira') {
      const version = integrationValue('jira', 'apiVersion', 'TOTO_JIRA_API_VERSION');
      if (version !== '' && ![2, 3, '2', '3'].includes(version)) {
        throw configurationError('Jira API 版本必须是 2 或 3。');
      }
      options.apiVersion = version === '' ? 3 : Number(version);
    }
    Object.defineProperties(options, { token: { value: token }, username: { value: username } });
    integrations[kind] = options;
  }
  const redact = makeRedactor([...Object.values(fallback), ...Object.values(secrets)], integrations);
  const settings = {
    host: validText(value('host', 'TOTO_HOST'), '监听地址'),
    port: validInteger(value('port', 'TOTO_PORT'), '后端端口', 65535),
    uiPort: validInteger(value('uiPort', 'TOTO_UI_PORT'), '前端端口', 65535),
    project: validText(value('project', 'TOTO_PROJECT'), '项目名称'),
    environment: validText(value('environment', 'TOTO_ENVIRONMENT'), '环境名称'),
    dataDir: path.resolve(root, validText(value('dataDir', 'TOTO_DATA_DIR'), '数据目录')),
    allowWrites: validBoolean(value('allowWrites', 'TOTO_ALLOW_WRITES'), '允许写入选项'),
    targetUrl: validUrl(value('targetUrl', 'TOTO_TARGET_URL'), '被测地址'),
    integrationTimeoutMs: timeoutMs,
    redact,
  };
  if (!['127.0.0.1','localhost','::1'].includes(settings.host)) {
    throw configurationError('监听地址必须是 127.0.0.1、localhost 或 ::1。');
  }
  if (settings.port === settings.uiPort) throw configurationError('前端和后端端口不能相同。');
  settings.publicConfig = {
    host: redact(settings.host),
    port: settings.port,
    uiPort: settings.uiPort,
    project: redact(settings.project),
    environment: redact(settings.environment),
    allowWrites: settings.allowWrites,
    targetConfigured: Boolean(settings.targetUrl),
    integrations: Object.fromEntries(Object.entries(integrations).map(([kind, options]) =>
      [kind, { configured: options.configured }])),
  };
  Object.defineProperty(settings, 'integrations', { value: integrations });
  return settings;
}

function sealCredentials({ root = APP_ROOT, env = process.env, input, argv = [] } = {}) {
  root = path.resolve(root);
  const { value } = readLayers(root, argv, env);
  const file = credentialsPath(root, value('credentialsFile', 'TOTO_CREDENTIALS_FILE'));
  const provided = aliases(typeof input === 'string' ? parseObject(input, '凭据输入') : object(input, '凭据输入'));
  if (Object.keys(provided).some((key) => !SECRET_NAMES.includes(key))) {
    throw configurationError('凭据输入包含未知字段。');
  }
  const secrets = knownSecrets(provided);
  if (Object.keys(secrets).length === 0) throw configurationError('请至少提供一种凭据。');
  const plaintext = Buffer.from(JSON.stringify(secrets), 'utf8');
  let sealed;
  try {
    sealed = dpapi('Protect', plaintext).toString('base64');
  } finally {
    plaintext.fill(0);
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, sealed, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    throw configurationError('无法保存 DPAPI 凭据文件。');
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // The temporary file only contains DPAPI ciphertext.
    }
  }
}

if (require.main === module) {
  try {
    if (process.argv[2] !== 'seal-credentials') {
      throw configurationError('用法为 node src/core/settings.js seal-credentials [--credentials-file <文件>]。');
    }
    sealCredentials({ input: fs.readFileSync(0, 'utf8'), argv: process.argv.slice(3) });
    process.stdout.write('已保存 Windows DPAPI 凭据。\n');
  } catch (error) {
    process.stderr.write(`${error.code === 'INVALID_CONFIGURATION' ? error.message : '无法读取凭据输入。'}\n`);
    process.exitCode = 1;
  }
}

module.exports = { loadSettings, sealCredentials };
