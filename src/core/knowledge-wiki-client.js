'use strict';

const { fetchWikiResource, wikiResource, wikiPageId, WIKI_PAGE_ID } = require('./integrations');

const ATTACHMENT_ID = /^(?:att)?\d{1,24}$/i;
const SHORT_CODE = /^[A-Za-z0-9_-]{1,128}$/;
const PAGE_SIZE = 50;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const SHORT_REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function wikiFailure(message, code = 'WIKI_RESPONSE_INVALID') {
  return Object.assign(new Error(message), { code });
}

function rowId(value, pattern, settings) {
  const id = typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : '';
  return pattern.test(id) && settings.redact(id) === id ? id : null;
}

async function* paginate(settings, route, params, signal, maxRows) {
  let start = 0;
  for (;;) {
    const query = new URLSearchParams({ ...params, limit: PAGE_SIZE, start });
    const request = wikiResource(settings, `${route}?${query}`);
    const response = await fetchWikiResource(settings, request.href, { signal });
    const items = response?.results;
    if (!Array.isArray(items) || items.length > PAGE_SIZE ||
        (response.start !== undefined && response.start !== start) ||
        (response.size !== undefined && response.size !== items.length)) {
      throw wikiFailure('Wiki 返回了无效的分页结果。');
    }
    if (start + items.length > maxRows) throw wikiFailure('Wiki 列表超过本地同步上限。');
    yield items;
    const next = response?._links?.next;
    if (next != null && next !== '') {
      const target = wikiResource(settings, next, request);
      if (target.pathname !== request.pathname || target.searchParams.get('start') !== String(start + items.length) || !items.length) {
        throw wikiFailure('Wiki 返回了无效的下一页位置。');
      }
    } else {
      const limit = Number.isSafeInteger(response.limit) && response.limit > 0
        ? Math.min(PAGE_SIZE, response.limit) : PAGE_SIZE;
      if (items.length < limit) return;
    }
    start += items.length;
  }
}

async function* spaceInventory(settings, space, signal) {
  for await (const items of paginate(settings, '/rest/api/content', {
    spaceKey: space, status: 'current', type: 'page', expand: 'version,ancestors,space',
  }, signal, 20000)) {
    yield items.map((item) => {
      const id = rowId(item?.id, WIKI_PAGE_ID, settings);
      const version = item?.version?.number;
      if (!id || !Number.isSafeInteger(version) || version < 1 ||
          (item.type !== undefined && item.type !== 'page') ||
          (item.space !== undefined && item.space?.key !== space)) {
        throw wikiFailure('Wiki 空间目录包含无效页面。');
      }
      const parent = Array.isArray(item.ancestors) ? item.ancestors.at(-1)?.id : null;
      return { id, version, parentId: rowId(parent, WIKI_PAGE_ID, settings) };
    });
  }
}

async function attachmentInventory(settings, pageId, signal) {
  const attachments = new Map();
  for await (const items of paginate(settings, `/rest/api/content/${pageId}/child/attachment`,
    { expand: 'version,extensions' }, signal, 2000)) {
    for (const item of items) {
      const id = rowId(item?.id, ATTACHMENT_ID, settings);
      const version = item?.version?.number;
      const download = item?._links?.download;
      const name = typeof item?.title === 'string'
        ? settings.redact(item.title).replace(/[\\/\p{Cc}]/gu, '_').trim().slice(0, 240) : '';
      const size = item?.extensions?.fileSize ?? null;
      if (!id || !Number.isSafeInteger(version) || version < 1 || !name || typeof download !== 'string' ||
          (item.type !== undefined && item.type !== 'attachment') || attachments.has(id) ||
          (size !== null && (!Number.isSafeInteger(size) || size < 0))) {
        throw wikiFailure('Wiki 附件目录包含无效记录。');
      }
      const url = wikiResource(settings, download);
      const context = new URL(settings.integrations.wiki.baseUrl).pathname.replace(/\/$/, '');
      if (!url.pathname.startsWith(`${context}/download/attachments/${pageId}/`)) {
        throw wikiFailure('Wiki 附件地址与所属页面不匹配。');
      }
      if (url.searchParams.has('version') && url.searchParams.get('version') !== String(version)) {
        throw wikiFailure('Wiki 附件地址与目录版本不匹配。');
      }
      url.searchParams.set('version', String(version));
      attachments.set(id, { id, name, version, url: url.href, size });
    }
  }
  return [...attachments.values()];
}

async function attachmentBytes(settings, url, expectedSize, signal) {
  const overLimit = () => wikiFailure('附件超过 5 MiB 的下载上限。', 'WIKI_ATTACHMENT_LIMIT');
  if (expectedSize !== null && expectedSize > MAX_ATTACHMENT_BYTES) throw overLimit();
  return fetchWikiResource(settings, url, {
    signal,
    accept: 'application/octet-stream, */*',
    async read(response) {
      if (!response.body) {
        if (expectedSize === 0 || (expectedSize === null && response.status === 204)) return Buffer.alloc(0);
        throw wikiFailure('Wiki 附件响应缺少正文。', 'INTEGRATION_RESPONSE_INVALID');
      }
      const contentLength = response.headers.get('content-length');
      const encoding = response.headers.get('content-encoding');
      const declared = (!encoding || encoding === 'identity') && /^\d+$/.test(contentLength) ? Number(contentLength) : null;
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        if (declared !== null && declared > MAX_ATTACHMENT_BYTES) throw overLimit();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_ATTACHMENT_BYTES) throw overLimit();
          chunks.push(value);
        }
        if ((declared !== null && declared !== total) || (expectedSize !== null && expectedSize !== total)) {
          throw wikiFailure('Wiki 附件的实收字节数与声明大小不一致。', 'INTEGRATION_RESPONSE_INVALID');
        }
        return Buffer.concat(chunks, total);
      } finally {
        await reader.cancel().catch(() => {});
      }
    },
  });
}

async function shortLinkTarget(settings, code, signal) {
  const base = settings.integrations.wiki.baseUrl;
  let url = wikiResource(settings, `/x/${code}`);
  const requested = new Set();
  for (let hop = 0; hop < 6; hop++) {
    if (requested.has(url.href)) break;
    requested.add(url.href);
    const location = await fetchWikiResource(settings, url.href, {
      signal,
      redirect: 'manual',
      accept: 'text/html',
      async read(response) {
        await response.body?.cancel().catch(() => {});
        return SHORT_REDIRECT_CODES.has(response.status) ? response.headers.get('location') : null;
      },
    });
    if (!location) break;
    url = wikiResource(settings, location, url);
    const id = wikiPageId(url, base);
    if (id && settings.redact(id) === id) return id;
  }
  throw wikiFailure('Wiki 短链没有可识别的页面编号。', 'WIKI_SHORT_LINK_UNRESOLVED');
}

module.exports = {
  attachmentInventory, attachmentBytes, spaceInventory, shortLinkTarget, ATTACHMENT_ID, SHORT_CODE, MAX_ATTACHMENT_BYTES,
};
