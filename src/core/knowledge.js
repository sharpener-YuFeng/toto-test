'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { transaction } = require('./wiki');
const { wikiResource } = require('./integrations');
const {
  attachmentInventory, attachmentBytes, spaceInventory, shortLinkTarget, ATTACHMENT_ID, SHORT_CODE,
} = require('./knowledge-wiki-client');

const SPACE_KEY = /^[A-Za-z0-9_~-]{1,128}$/;
const CACHE_LIMIT = 100 * 1024 * 1024;
const PAGE_LIST_SIZE = 50;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS wiki_sync_jobs (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, space TEXT NOT NULL,
    mode TEXT NOT NULL, attachments INTEGER NOT NULL, cache_attachments INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL, phase TEXT NOT NULL, updated TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0, processed INTEGER NOT NULL DEFAULT 0,
    fetched INTEGER NOT NULL DEFAULT 0, attachments_skipped INTEGER NOT NULL DEFAULT 0, error TEXT, failed_page TEXT
  );
  CREATE INDEX IF NOT EXISTS wiki_sync_jobs_source ON wiki_sync_jobs(source,space,updated);
  CREATE TABLE IF NOT EXISTS wiki_sync_items (
    job_id TEXT NOT NULL, page_id TEXT NOT NULL, version INTEGER NOT NULL, parent_id TEXT,
    synced INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (job_id,page_id)
  );
  CREATE INDEX IF NOT EXISTS wiki_sync_items_pending ON wiki_sync_items(job_id,synced,page_id);
  CREATE TABLE IF NOT EXISTS wiki_space_pages (
    source TEXT NOT NULL, space TEXT NOT NULL, page_id TEXT NOT NULL, parent_id TEXT,
    PRIMARY KEY (source,space,page_id)
  );
  CREATE TABLE IF NOT EXISTS wiki_attachments (
    source TEXT NOT NULL, page_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
    version INTEGER NOT NULL, size INTEGER, content BLOB, sha256 TEXT,
    PRIMARY KEY (source,page_id,id)
  );
`;

const bad = (message) => Object.assign(new Error(message), { status: 400, code: 'WIKI_INPUT' });
const now = () => new Date().toISOString();
const SYNC_PHASES = new Set(['inventory', 'content']);

function createKnowledge({ db, settings, wiki, audit = () => {} }) {
  db.exec(SCHEMA);
  db.prepare(`UPDATE wiki_sync_jobs SET status='paused',error='工作台已停止，可继续同步。'
    WHERE status='running'`).run();
  const active = new Map();
  let closed = false;
  const source = wiki.cacheSource;
  const requireConfigured = () => {
    if (!settings.integrations.wiki.configured) throw bad('请先配置 Wiki 集成。');
  };
  const safeError = (error) => /^(?:WIKI_|INTEGRATION_|INVALID_INTEGRATION_INPUT)/.test(error?.code)
    ? settings.redact(error.message) : '同步未完成，请检查 Wiki 服务和本地存储。';
  const readJob = db.prepare('SELECT * FROM wiki_sync_jobs WHERE source=? AND id=?');
  const putItem = db.prepare('INSERT OR IGNORE INTO wiki_sync_items(job_id,page_id,version,parent_id) VALUES (?,?,?,?)');
  const pageScope = db.prepare('SELECT COUNT(*) AS n FROM wiki_space_pages WHERE source=? AND space=?');
  const attachmentRow = db.prepare(`
    SELECT id,name,url,version,size,length(content) AS cached_bytes,sha256 FROM wiki_attachments
    WHERE source=? AND page_id=? AND id=?
  `);

  function spaceKey(value) {
    if (typeof value !== 'string' || !SPACE_KEY.test(value.trim()) || settings.redact(value.trim()) !== value.trim()) {
      throw bad('请输入有效的 Wiki 空间键。');
    }
    return value.trim();
  }

  function jobView(row) {
    return {
      id: row.id, space: row.space, mode: row.mode, includeAttachments: Boolean(row.attachments),
      cacheAttachments: Boolean(row.cache_attachments), attachmentsSkipped: row.attachments_skipped,
      status: row.status, phase: row.phase, total: row.total, processed: row.processed, fetched: row.fetched,
      failedPage: row.failed_page, error: row.error && settings.redact(row.error), updatedAt: row.updated,
    };
  }

  function attachmentView(row) {
    return {
      id: row.id, name: settings.redact(row.name), version: row.version, bytes: row.size,
      cachedBytes: row.cached_bytes, sha256: row.sha256, cached: row.cached_bytes !== null,
    };
  }

  function schedule(key, run) {
    if (closed) throw bad('工作台正在关闭。');
    if (active.has(key)) throw bad('此操作正在进行，请稍后再试。');
    const controller = new AbortController();
    const task = Promise.resolve().then(() => run(controller.signal)).finally(() => active.delete(key));
    active.set(key, { controller, task });
    return task;
  }

  function cachedAttachments(pageId) {
    return db.prepare(`
      SELECT id,name,version,size,length(content) AS cached_bytes,sha256 FROM wiki_attachments
      WHERE source=? AND page_id=? ORDER BY name,id
    `).all(source(), pageId).map(attachmentView);
  }

  async function syncAttachments(pageId, signal) {
    const scope = source();
    const inventory = await attachmentInventory(settings, pageId, signal);
    transaction(db, () => {
      const current = new Set(db.prepare('SELECT id FROM wiki_attachments WHERE source=? AND page_id=?')
        .all(scope, pageId).map((row) => row.id));
      const upsert = db.prepare(`
        INSERT INTO wiki_attachments(source,page_id,id,name,version,url,size) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(source,page_id,id) DO UPDATE SET name=excluded.name,version=excluded.version,url=excluded.url,
          size=excluded.size,content=CASE WHEN excluded.version=wiki_attachments.version
            AND excluded.size IS wiki_attachments.size THEN wiki_attachments.content END,
          sha256=CASE WHEN excluded.version=wiki_attachments.version
            AND excluded.size IS wiki_attachments.size THEN wiki_attachments.sha256 END
        WHERE excluded.version >= wiki_attachments.version
      `);
      for (const item of inventory) {
        upsert.run(scope, pageId, item.id, item.name, item.version, item.url, item.size);
        current.delete(item.id);
      }
      const remove = db.prepare('DELETE FROM wiki_attachments WHERE source=? AND page_id=? AND id=?');
      for (const id of current) remove.run(scope, pageId, id);
    });
    return cachedAttachments(pageId);
  }

  async function cacheAttachment(scope, pageId, row, signal) {
    requireConfigured();
    const data = await attachmentBytes(settings, row.url, row.size, signal);
    const sha256 = createHash('sha256').update(data).digest('hex');
    transaction(db, () => {
      const { bytes } = db.prepare('SELECT coalesce(sum(length(content)),0) AS bytes FROM wiki_attachments WHERE source=?').get(scope);
      if (bytes + data.length > CACHE_LIMIT) throw bad('本站附件缓存已达 100 MiB，请先清除部分本地附件。');
      db.prepare('UPDATE wiki_attachments SET content=?,sha256=? WHERE source=? AND page_id=? AND id=?')
        .run(data, sha256, scope, pageId, row.id);
    });
    audit('wiki.attachment.cached', { pageId, id: row.id, bytes: data.length });
    return { data, sha256 };
  }

  async function downloadAttachment(pageId, id, signal) {
    const scope = source();
    const row = attachmentRow.get(scope, pageId, id);
    if (!row) throw bad('本地没有该附件，请先同步附件目录。');
    const { data, sha256 } = row.cached_bytes === null ? await cacheAttachment(scope, pageId, row, signal) : {
      data: Buffer.from(db.prepare('SELECT content FROM wiki_attachments WHERE source=? AND page_id=? AND id=?')
        .get(scope, pageId, id).content),
      sha256: row.sha256,
    };
    if (row.cached_bytes !== null && createHash('sha256').update(data).digest('hex') !== sha256) {
      audit('wiki.attachment.corrupt',{pageId,id});
      throw bad('附件缓存校验失败，请清除本地副本后重新下载。');
    }
    return { name: settings.redact(row.name), base64: data.toString('base64'), bytes: data.length, sha256 };
  }

  async function syncPageAttachments(job, pageId, signal) {
    if (!job.attachments) return 0;
    return schedule(`attachment:${pageId}`, async () => {
      const inventory = await syncAttachments(pageId, signal);
      let skipped = 0;
      if (job.cache_attachments) {
        for (const item of inventory) {
          signal.throwIfAborted();
          if (item.cached) continue;
          const row = attachmentRow.get(job.source, pageId, item.id);
          try { await cacheAttachment(job.source, pageId, row, signal); }
          catch (error) {
            if (error.code !== 'WIKI_ATTACHMENT_LIMIT') throw error;
            skipped++;
            audit('wiki.attachment.skipped', { pageId, id: item.id, reason: 'SIZE_LIMIT' });
          }
        }
      }
      return skipped;
    });
  }

  function shortCode(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    const code = SHORT_CODE.test(text) ? text : wikiResource(settings, text).pathname.match(/\/x\/([A-Za-z0-9_-]{1,128})\/?$/)?.[1];
    if (!code || settings.redact(code) !== code) throw bad('请输入 Wiki 短链或短链编号。');
    return code;
  }

  async function resolveShortLink(code, signal, refresh = false) {
    const existing = wiki.getShortlinkTarget(code);
    if (!refresh && existing && settings.redact(existing) === existing) return { code, pageId: existing, cached: true };
    const pageId = await shortLinkTarget(settings, code, signal);
    wiki.saveShortlinkTarget(code, pageId);
    return { code, pageId, cached: false };
  }

  async function syncSpace(job, signal) {
    const { id, space, mode } = job;
    const scope = job.source;
    const attemptedLinks = new Set();
    let failedPage = null;
    try {
      if (job.phase === 'inventory') {
        // Offsets can shift after an interrupted listing. Rebuild the inventory before publishing membership.
        db.prepare('DELETE FROM wiki_sync_items WHERE job_id=?').run(id);
        let total = 0;
        for await (const batch of spaceInventory(settings, space, signal)) {
          signal.throwIfAborted();
          transaction(db, () => {
            for (const item of batch) {
              if (!putItem.run(id, item.id, item.version, item.parentId).changes) {
                throw bad('Wiki 目录分页出现重复页面，请重新获取目录。');
              }
            }
            total += batch.length;
            db.prepare('UPDATE wiki_sync_jobs SET total=?,updated=? WHERE id=?').run(total, now(), id);
          });
        }
        db.prepare("UPDATE wiki_sync_jobs SET phase='content',total=?,updated=? WHERE id=?").run(total, now(), id);
      }
      const pending = db.prepare('SELECT * FROM wiki_sync_items WHERE job_id=? AND synced=0 ORDER BY page_id LIMIT 1');
      for (let item; (item = pending.get(id));) {
        signal.throwIfAborted();
        const pageId = item.page_id;
        failedPage = pageId;
        const fetched = mode === 'full' || wiki.cachedVersion(pageId) < item.version;
        if (fetched) await wiki.sync(pageId, signal, item.version);
        for (const { code, pageId: targetId } of wiki.getShortlinks(pageId)) {
          if (targetId || attemptedLinks.has(code)) continue;
          attemptedLinks.add(code);
          // A broken link is reported by the link check and does not invalidate the page contents.
          try { await resolveShortLink(code, signal); }
          catch (error) {
            if (!/^WIKI_|^INTEGRATION_/.test(error?.code)) throw error;
            signal.throwIfAborted();
          }
        }
        const skipped = await syncPageAttachments(job, pageId, signal);
        signal.throwIfAborted();
        transaction(db, () => {
          db.prepare('UPDATE wiki_sync_items SET synced=1 WHERE job_id=? AND page_id=?').run(id, pageId);
          db.prepare(`UPDATE wiki_sync_jobs SET processed=processed+1,fetched=fetched+?,
            attachments_skipped=attachments_skipped+?,updated=? WHERE id=?`).run(Number(fetched), skipped, now(), id);
        });
      }
      signal.throwIfAborted();
      transaction(db, () => {
        db.prepare('DELETE FROM wiki_space_pages WHERE source=? AND space=?').run(scope, space);
        db.prepare(`INSERT INTO wiki_space_pages(source,space,page_id,parent_id)
          SELECT ?,?,page_id,parent_id FROM wiki_sync_items WHERE job_id=?`).run(scope, space, id);
        db.prepare('DELETE FROM wiki_sync_items WHERE job_id=?').run(id);
        db.prepare("UPDATE wiki_sync_jobs SET status='completed',phase='done',updated=? WHERE id=?").run(now(), id);
      });
    } catch (error) {
      const message = signal.aborted ? '工作台已停止，可继续同步。' : safeError(error);
      db.prepare("UPDATE wiki_sync_jobs SET status='paused',error=?,failed_page=?,updated=? WHERE id=?")
        .run(message, failedPage, now(), id);
    }
    const result = jobView(readJob.get(scope, id));
    audit('wiki.space.finished', result);
  }

  function launch(job) {
    // Both the durable job and its start audit have committed before the background task begins.
    schedule(`space:${job.space}`, (signal) => syncSpace(job, signal)).catch((error) => {
      try { audit('wiki.space.worker-error', { id: job.id, status: 'failed', code: error.code }); }
      catch { /* The same local storage failure may prevent the audit insert. */ }
    });
    return jobView(job);
  }

  function start(input) {
    requireConfigured();
    const space = spaceKey(input.space);
    if (active.has(`space:${space}`)) throw bad('该空间正在同步。');
    const mode = input.mode ?? 'incremental';
    const withAttachments = input.includeAttachments ?? true;
    const withFiles = input.cacheAttachments ?? false;
    if (!['full', 'incremental'].includes(mode) || typeof withAttachments !== 'boolean' ||
        typeof withFiles !== 'boolean' || (withFiles && !withAttachments)) throw bad('Wiki 同步参数无效。');
    const id = randomUUID();
    const scope = source();
    transaction(db, () => {
      db.prepare(`DELETE FROM wiki_sync_items WHERE job_id IN
        (SELECT id FROM wiki_sync_jobs WHERE source=? AND space=? AND status='paused')`).run(scope, space);
      db.prepare("UPDATE wiki_sync_jobs SET status='superseded' WHERE source=? AND space=? AND status='paused'").run(scope, space);
      db.prepare(`INSERT INTO wiki_sync_jobs(id,source,space,mode,attachments,cache_attachments,status,phase,updated)
        VALUES (?,?,?,?,?,?,'running','inventory',?)`).run(id, scope, space, mode, Number(withAttachments), Number(withFiles), now());
      audit('wiki.space.started', { id, mode, status: 'running' });
    });
    return launch(readJob.get(scope, id));
  }

  function resume(input) {
    requireConfigured();
    const id = typeof input.id === 'string' && input.id.length === 36 ? input.id : '';
    const scope = source();
    const row = readJob.get(scope, id);
    if (!row || row.status !== 'paused' || !SYNC_PHASES.has(row.phase)) throw bad('没有可继续的 Wiki 同步任务。');
    if (active.has(`space:${row.space}`)) throw bad('该空间正在同步。');
    transaction(db, () => {
      db.prepare(`UPDATE wiki_sync_jobs SET status='running',error=NULL,failed_page=NULL,updated=?,
        total=CASE WHEN phase='inventory' THEN 0 ELSE total END WHERE id=?`).run(now(), id);
      audit('wiki.space.resumed', { id, mode: row.mode, status: 'running' });
    });
    return launch(readJob.get(scope, id));
  }

  function pages(input) {
    const space = spaceKey(input.space);
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 20000) throw bad('Wiki 分页位置无效。');
    const scope = source();
    const items = db.prepare(`
      SELECT p.id,p.title,p.version,p.synced_at AS syncedAt,s.parent_id AS parentId FROM wiki_space_pages s
      JOIN wiki_pages p ON p.source=s.source AND p.id=s.page_id
      WHERE s.source=? AND s.space=? ORDER BY p.title,p.id LIMIT ? OFFSET ?
    `).all(scope, space, PAGE_LIST_SIZE, offset).map((row) => ({ ...row, title: settings.redact(row.title) }));
    return { items, total: pageScope.get(scope, space).n, offset };
  }

  function status() {
    const scope = source();
    const spaces = db.prepare(`
      SELECT space,max(CASE WHEN status='completed' THEN updated END) AS lastSuccess FROM wiki_sync_jobs
      WHERE source=? GROUP BY space ORDER BY space
    `).all(scope).map((row) => ({ ...row, pages: pageScope.get(scope, row.space).n }));
    const jobs = db.prepare('SELECT * FROM wiki_sync_jobs WHERE source=? ORDER BY updated DESC,rowid DESC LIMIT 50')
      .all(scope).map(jobView);
    return { configured: Boolean(settings.integrations.wiki.configured), spaces, jobs };
  }

  function readPage(id) {
    return { ...wiki.read(id), shortLinks: wiki.getShortlinks(id) };
  }

  function attachmentInput(input) {
    const page = wiki.normalizeId(input.pageId);
    if (typeof input.id !== 'string' || !ATTACHMENT_ID.test(input.id) || settings.redact(input.id) !== input.id) {
      throw bad('Wiki 附件编号无效。');
    }
    return { page, id: input.id };
  }

  const actions = Object.freeze({
    'wiki.status': status,
    'wiki.pages': pages,
    'wiki.start': start,
    'wiki.resume': resume,
    'wiki.sync': async ({ pageId }) => schedule(`page:${wiki.normalizeId(pageId)}`, async (signal) => {
      const page = await wiki.sync(pageId, signal);
      audit('wiki.page.synced', { pageId: page.id, version: page.version });
      return readPage(page.id);
    }),
    'wiki.read': ({ pageId }) => readPage(pageId),
    'wiki.search': ({ query }) => wiki.search(query),
    'wiki.reindex': () => {
      const result = wiki.reindex();
      audit('wiki.index.rebuilt', result);
      return result;
    },
    'wiki.checkLinks': () => wiki.checkLinks(),
    'wiki.resolveShortLink': ({ value, refresh }) => {
      const code = shortCode(value);
      return schedule(`shortlink:${code}`, (signal) => resolveShortLink(code, signal, refresh === true));
    },
    'wiki.attachments': ({ pageId }) => cachedAttachments(wiki.normalizeId(pageId)),
    'wiki.syncAttachments': ({ pageId }) => {
      const page = wiki.normalizeId(pageId);
      return schedule(`attachment:${page}`, async (signal) => {
        const items = await syncAttachments(page, signal);
        audit('wiki.attachment.catalogued', { pageId: page, items: items.length });
        return items;
      });
    },
    'wiki.downloadAttachment': (input) => {
      const { page, id } = attachmentInput(input);
      return schedule(`attachment:${page}`, (signal) => downloadAttachment(page, id, signal));
    },
    'wiki.removeAttachment': (input) => {
      const { page, id } = attachmentInput(input);
      if (active.has(`attachment:${page}`)) throw bad('此页面的附件正在处理，请稍后重试。');
      const updated = db.prepare(`UPDATE wiki_attachments SET content=NULL,sha256=NULL
        WHERE source=? AND page_id=? AND id=? AND content IS NOT NULL`).run(source(), page, id);
      if (updated.changes) audit('wiki.attachment.removed', { pageId: page, id });
      return { removed: Boolean(updated.changes) };
    },
  });

  return {
    async call(action, input = {}) {
      if (closed) throw bad('工作台正在关闭。');
      if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw bad('未知的 Wiki 操作。');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Wiki 操作参数无效。');
      try { return await actions[action](input); }
      catch (error) { throw bad(safeError(error)); }
    },
    busy: () => active.size > 0,
    async close() {
      closed = true;
      for (const { controller } of active.values()) controller.abort();
      await Promise.allSettled([...active.values()].map(({ task }) => task));
    },
  };
}

module.exports = { createKnowledge };
