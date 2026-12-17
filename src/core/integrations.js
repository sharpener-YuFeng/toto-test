'use strict';

const KINDS = new Set(['ai', 'jira', 'wiki']);
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 64 * 1024;
const WIKI_PAGE_ID = /^\d{1,24}$/;

function integrationError(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizeInput(kind, input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw integrationError('INVALID_INTEGRATION_INPUT', '请输入待处理的内容。');
  }
  const text = input.trim();
  if (kind === 'ai' && text.length > 24000) {
    throw integrationError('INVALID_INTEGRATION_INPUT', 'AI 输入最多支持 24000 个字符。');
  }
  if (kind === 'jira' && !/^[A-Za-z][A-Za-z0-9_]{0,63}-[1-9]\d{0,15}$/.test(text)) {
    throw integrationError('INVALID_INTEGRATION_INPUT', '请输入 Jira 问题编号，例如 DEMO-123。');
  }
  if (kind === 'wiki' && !WIKI_PAGE_ID.test(text)) {
    throw integrationError('INVALID_INTEGRATION_INPUT', '请输入 Wiki 页面数字编号。');
  }
  return kind === 'jira' ? text.toUpperCase() : text;
}

function authorization({ token, username }) {
  if (!token) return undefined;
  if (!username) return `Bearer ${token}`;
  return `Basic ${Buffer.from(`${username}:${token}`, 'utf8').toString('base64')}`;
}

async function readJson(response) {
  if (!response.body) throw integrationError('INTEGRATION_RESPONSE_INVALID', '集成响应为空。');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) {
        throw integrationError('INTEGRATION_RESPONSE_INVALID', '集成响应超过大小限制。');
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      throw integrationError('INTEGRATION_RESPONSE_INVALID', '集成响应不是有效的 JSON。');
    }
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const DRAFT_INSTRUCTIONS = 'Return only a JSON object with name and steps. Each step must contain type "api", a path starting with "/", an integer expectStatus between 100 and 599, and optional contains text. Use only read-only GET paths on the test target. Do not include credentials or absolute URLs.';

function usesResponsesApi(endpoint) {
  return /\/responses\/?$/.test(new URL(endpoint).pathname);
}

function requestFor(kind, input, options, sync = false) {
  if (kind === 'ai') {
    const payload = usesResponsesApi(options.endpoint)
      ? { instructions: DRAFT_INSTRUCTIONS, input }
      : { messages: [{ role: 'system', content: DRAFT_INSTRUCTIONS }, { role: 'user', content: input }] };
    return {
      url: options.endpoint,
      method: 'POST',
      body: JSON.stringify({ model: options.model, store: false, ...payload }),
    };
  }
  const base = options.baseUrl.replace(/\/$/, '');
  return {
    method: 'GET',
    url: kind === 'jira'
      ? `${base}/rest/api/${options.apiVersion ?? 3}/issue/${input}?fields=summary,description`
      : `${base}/rest/api/content/${input}?expand=${sync ? 'body.storage,version' : 'body.storage'}`,
  };
}

async function fetchIntegration(request, options, timeoutMs, operation = {}) {
  const headers = { accept: operation.accept ?? 'application/json' };
  const auth = authorization(options);
  if (auth) headers.authorization = auth;
  if (request.body) headers['content-type'] = 'application/json';
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = operation.signal ? AbortSignal.any([operation.signal, timeout]) : timeout;
  try {
    const response = await fetch(request.url, {
      method: request.method,
      body: request.body,
      headers,
      signal,
      redirect: operation.redirect ?? 'error',
    });
    if (operation.redirect === 'manual' && response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return operation.read(response);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(integrationError('INTEGRATION_HTTP_ERROR', `集成服务返回 HTTP ${response.status}。`),
        { status: response.status });
    }
    return await (operation.read ?? readJson)(response);
  } catch (error) {
    if (operation.signal?.aborted) throw integrationError('INTEGRATION_INTERRUPTED', '集成请求已中止。');
    if (timeout.aborted) {
      throw integrationError('INTEGRATION_TIMEOUT', '集成请求超时。');
    }
    if (['INTEGRATION_HTTP_ERROR', 'INTEGRATION_RESPONSE_INVALID', 'WIKI_ATTACHMENT_LIMIT'].includes(error.code)) throw error;
    throw integrationError('INTEGRATION_REQUEST_FAILED', '无法连接集成服务。');
  }
}

function aiContent(response, responsesApi) {
  if (responsesApi && response?.status === 'completed' && Array.isArray(response.output)) {
    const parts = response.output.flatMap((item) =>
      item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content) ? item.content : []);
    if (parts.some((part) => part?.type === 'refusal')) return undefined;
    return parts.filter((part) => part?.type === 'output_text').map((part) => part.text).join('');
  }
  if (!responsesApi) {
    const choice = response?.choices?.[0];
    if (choice?.message?.refusal || (choice?.finish_reason && choice.finish_reason !== 'stop')) return undefined;
    return choice?.message?.content;
  }
}

function isSafeDraftPath(route, redact) {
  if (!/^\/(?!\/)[^\s\\#\p{Cc}]*$/u.test(route) || route.length > 2048 || route.includes('{{')) return false;
  try {
    const url = new URL(route, 'https://draft.invalid');
    const decoded = decodeURIComponent(route.replace(/\+/g, ' '));
    return url.origin === 'https://draft.invalid' && redact(route) === route && redact(decoded) === decoded &&
      ![...url.searchParams.keys()].some((name) => /^(?:access[_-]?token|password|authorization|cookie|token|api[_-]?key|secret)$/i.test(name));
  } catch {
    return false;
  }
}

function aiResult(response, redact, responsesApi) {
  const content = aiContent(response, responsesApi);
  if (typeof content !== 'string') {
    throw integrationError('INTEGRATION_RESPONSE_INVALID', 'AI 响应缺少有效的用例 JSON。');
  }
  let draft;
  try {
    draft = JSON.parse(content.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, '$1'));
  } catch {
    throw integrationError('INTEGRATION_RESPONSE_INVALID', 'AI 响应缺少有效的用例 JSON。');
  }
  if (typeof draft?.name !== 'string' || !draft.name.trim() || draft.name.length > 200 ||
      !Array.isArray(draft.steps) || !draft.steps.length || draft.steps.length > 50) {
    throw integrationError('INTEGRATION_RESPONSE_INVALID', 'AI 用例需要名称和 1 到 50 个步骤。');
  }
  const steps = draft.steps.map((step) => {
    const route = typeof step?.path === 'string' ? step.path : '';
    if (step?.type !== 'api' || (step.method !== undefined && step.method !== 'GET') ||
        (step.write !== undefined && step.write !== false) || !isSafeDraftPath(route, redact) ||
        !Number.isInteger(step.expectStatus) || step.expectStatus < 100 || step.expectStatus > 599 ||
        (step.contains !== undefined && (typeof step.contains !== 'string' || step.contains.length > 8192))) {
      throw integrationError('INTEGRATION_RESPONSE_INVALID', 'AI 用例包含无效的只读 API 步骤。');
    }
    const result = { type: 'api', path: route, expectStatus: step.expectStatus };
    if (step.contains !== undefined) result.contains = redact(step.contains);
    return result;
  });
  return { name: redact(draft.name.trim()), steps };
}

function jiraDescription(value) {
  if (typeof value === 'string') return value;
  const text = [];
  const pending = [value];
  while (pending.length) {
    const node = pending.pop();
    if (node === '\n') text.push(node);
    if (!node || typeof node !== 'object') continue;
    if (typeof node.text === 'string') text.push(node.text);
    if (node.type === 'hardBreak') text.push('\n');
    if (['paragraph', 'heading', 'listItem', 'codeBlock'].includes(node.type)) pending.push('\n');
    if (Array.isArray(node.content)) {
      for (let index = node.content.length - 1; index >= 0; index--) pending.push(node.content[index]);
    }
  }
  return text.join('').trim();
}

function decodeEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#x[0-9a-f]{1,8}|#\d{1,10});/gi, (raw, entity) => {
    const key = entity.toLowerCase();
    if (Object.hasOwn(named, key)) return named[key];
    const codepoint = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    return codepoint > 0 && codepoint <= 0x10ffff && !(codepoint >= 0xd800 && codepoint <= 0xdfff)
      ? String.fromCodePoint(codepoint) : raw;
  });
}

function wikiMarkup(value) {
  return typeof value === 'string'
    ? value.replace(/(<!\[CDATA\[[\s\S]*?\]\]>)|<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\2\s*>/gi,
      (_, cdata) => cdata ?? '')
    : '';
}

function wikiBody(markup) {
  return markup.split(/<!\[CDATA\[([\s\S]*?)\]\]>/)
    .map((part, index) => index % 2 ? part : decodeEntities(part
      .replace(/<br\s*\/?\s*>|<\/(?:p|li|div|h[1-6]|tr|ac:plain-text-body)>/gi, '\n')
      .replace(/<(?:[^"'<>]|"[^"]*"|'[^']*')*>/g, '')))
    .join('').trim();
}

function wikiPageId(url, baseUrl) {
  const base = new URL(baseUrl);
  const context = base.pathname.replace(/\/$/, '');
  if (!url || url.origin !== base.origin || url.username || url.password || !url.pathname.startsWith(`${context}/`)) return null;
  const route = url.pathname.slice(context.length);
  const id = route === '/pages/viewpage.action' ? url.searchParams.get('pageId')
    : route.match(/^\/(?:spaces\/[^/]+\/)?pages\/(\d{1,24})(?:\/|$)/)?.[1];
  return id && WIKI_PAGE_ID.test(id) ? id : null;
}

function wikiLinks(markup, baseUrl, redact) {
  const base = new URL(baseUrl.replace(/\/?$/, '/'));
  const context = base.pathname.replace(/\/$/, '');
  const links = new Set();
  const shorts = new Set();
  const attributes = (text) => [...text.matchAll(/([^\s=/"'<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)];
  const linkMarkup = markup.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  for (const [, tag, text] of linkMarkup.matchAll(/<(a|ri:page)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const [, attribute, quoted, singleQuoted, unquoted] of attributes(text)) {
      const value = decodeEntities(quoted ?? singleQuoted ?? unquoted).trim();
      let id = value;
      if (tag.toLowerCase() === 'a' && attribute.toLowerCase() === 'href' && !value.startsWith('#')) {
        const url = URL.parse(value, base);
        id = wikiPageId(url, baseUrl);
        if (url?.origin === base.origin && !url.username && !url.password) {
          const route = url.pathname.startsWith(`${context}/`) ? url.pathname.slice(context.length) : url.pathname;
          const code = route.match(/^\/x\/([A-Za-z0-9_-]{1,128})\/?$/)?.[1];
          if (code && redact(code) === code) shorts.add(code);
        }
      } else if (tag.toLowerCase() !== 'ri:page' || attribute.toLowerCase() !== 'ri:content-id') {
        continue;
      }
      if (id && WIKI_PAGE_ID.test(id) && redact(id) === id) links.add(id);
    }
  }
  return { links: [...links], shortLinks: [...shorts] };
}

function sourceResult(kind, response, redact) {
  const isJira = kind === 'jira';
  const title = isJira ? response?.fields?.summary : response?.title;
  if (typeof title !== 'string' || !title.trim()) {
    throw integrationError('INTEGRATION_RESPONSE_INVALID', '集成响应缺少标题。');
  }
  const value = response?.body?.storage?.value;
  if (!isJira && typeof value !== 'string') {
    throw integrationError('INTEGRATION_RESPONSE_INVALID', 'Wiki 响应缺少页面正文。');
  }
  const body = isJira ? jiraDescription(response.fields.description) : wikiBody(wikiMarkup(value));
  return { text: redact([title.trim(), body].filter(Boolean).join('\n\n')).slice(0, MAX_TEXT_LENGTH) };
}

function integrationOptions(settings, kind) {
  if (!KINDS.has(kind)) throw integrationError('INVALID_INTEGRATION_INPUT', '未知的集成类型。');
  const options = settings.integrations[kind];
  if (!options.configured) {
    const labels = { ai: 'AI', jira: 'Jira', wiki: 'Wiki' };
    throw integrationError('INTEGRATION_NOT_CONFIGURED', `${labels[kind]} 集成尚未配置。`);
  }
  return options;
}

async function integrate(settings, kind, input) {
  const options = integrationOptions(settings, kind);
  const normalizedInput = normalizeInput(kind, input);
  const text = kind === 'ai' ? settings.redact(normalizedInput) : normalizedInput;
  const response = await fetchIntegration(requestFor(kind, text, options), options, settings.integrationTimeoutMs);
  return kind === 'ai' ? aiResult(response, settings.redact, usesResponsesApi(options.endpoint))
    : sourceResult(kind, response, settings.redact);
}

async function fetchWikiPage(settings, input, signal) {
  const options = integrationOptions(settings, 'wiki');
  const id = normalizeInput('wiki', input);
  if (settings.redact(id) !== id) {
    throw integrationError('INVALID_INTEGRATION_INPUT', 'Wiki 页面编号包含凭据。');
  }
  const response = await fetchIntegration(requestFor('wiki', id, options, true), options, settings.integrationTimeoutMs, { signal });
  const title = response?.title;
  const body = response?.body?.storage?.value;
  const version = response?.version?.number;
  const responseId = Number.isSafeInteger(response?.id) ? String(response.id) : response?.id;
  if (responseId !== id || typeof title !== 'string' || !title.trim() ||
      typeof body !== 'string' || !Number.isSafeInteger(version) || version < 1 ||
      (response.type !== undefined && response.type !== 'page')) {
    throw integrationError('INTEGRATION_RESPONSE_INVALID', 'Wiki 响应缺少匹配的页面编号、标题、正文或版本。');
  }
  const markup = wikiMarkup(body);
  return {
    id, version,
    title: settings.redact(title.trim()),
    text: settings.redact(wikiBody(markup)),
    ...wikiLinks(markup, options.baseUrl, settings.redact),
  };
}

function wikiResource(settings, input, relativeTo) {
  const options = integrationOptions(settings, 'wiki');
  const base = new URL(options.baseUrl.replace(/\/?$/, '/'));
  const context = base.pathname.replace(/\/$/, '');
  const route = typeof input === 'string' && /^\/(?:rest|download|x|pages|spaces)\//.test(input) &&
    context && !input.startsWith(`${context}/`) ? context + input : input;
  const target = typeof route === 'string' && route.length <= 2048 && !/[\\\s\p{Cc}]/u.test(route)
    ? URL.parse(route, relativeTo ?? base) : null;
  if (!target || target.origin !== base.origin || target.username || target.password ||
      !target.pathname.startsWith(base.pathname) || settings.redact(target.href) !== target.href ||
      [...target.searchParams.keys()].some((key) => /(?:token|secret|password|credential|authorization|signature|api[_-]?key)/i.test(key))) {
    throw integrationError('WIKI_UNSAFE_URL', 'Wiki 链接不在配置的站点范围内，或含有不允许的参数。');
  }
  target.hash = '';
  return target;
}

function fetchWikiResource(settings, route, operation) {
  const url = wikiResource(settings, route);
  const options = integrationOptions(settings, 'wiki');
  return fetchIntegration({ url, method: 'GET' }, options, settings.integrationTimeoutMs, operation);
}

module.exports = { integrate, fetchWikiPage, fetchWikiResource, wikiResource, wikiPageId, WIKI_PAGE_ID };
