'use strict';

const { createHash } = require('node:crypto');
const { Converter } = require('opencc-js');
const { fetchWikiPage, WIKI_PAGE_ID } = require('./integrations');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS wiki_pages (
    source TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    version INTEGER NOT NULL,
    synced_at TEXT NOT NULL,
    links TEXT NOT NULL,
    search_text TEXT NOT NULL,
    UNIQUE (source, id)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS wiki_search USING fts5(
    search_text, content='wiki_pages', tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS wiki_pages_insert AFTER INSERT ON wiki_pages BEGIN
    INSERT INTO wiki_search(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
  CREATE TRIGGER IF NOT EXISTS wiki_pages_update AFTER UPDATE OF search_text ON wiki_pages BEGIN
    INSERT INTO wiki_search(wiki_search, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
    INSERT INTO wiki_search(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
  CREATE TRIGGER IF NOT EXISTS wiki_pages_delete AFTER DELETE ON wiki_pages BEGIN
    INSERT INTO wiki_search(wiki_search, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
  END;
  CREATE TABLE IF NOT EXISTS wiki_page_shortlinks (
    source TEXT NOT NULL, page_id TEXT NOT NULL, code TEXT NOT NULL,
    PRIMARY KEY (source, page_id, code)
  );
  CREATE TABLE IF NOT EXISTS wiki_shortlinks (
    source TEXT NOT NULL, code TEXT NOT NULL, page_id TEXT NOT NULL,
    PRIMARY KEY (source, code)
  );
  CREATE TABLE IF NOT EXISTS wiki_index_versions (
    version INTEGER PRIMARY KEY
  );
`;

function wikiError(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizeText(value) {
  return value.normalize('NFKC').toLowerCase();
}

const toSimplified = Converter({ from: 'tw', to: 'cn' });
const toMainland = Converter({ from: 'twp', to: 'cn' });

function searchVariants(original) {
  return [...new Set([original, toSimplified(original), toMainland(original)])];
}

function documentIndex(title, text) {
  return searchVariants(normalizeText(`${title}\n${text}`)).join('\n\n');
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

function createWiki(db, settings) {
  db.exec(SCHEMA);
  if (!db.prepare('SELECT 1 FROM wiki_index_versions WHERE version = 1').get()) {
    transaction(db, () => {
      // Upgrade older offline caches from the saved redacted text with no remote requests.
      db.exec("INSERT INTO wiki_search(wiki_search) VALUES ('rebuild')");
      const update = db.prepare('UPDATE wiki_pages SET search_text = ? WHERE rowid = ?');
      for (const row of db.prepare('SELECT rowid, title, text FROM wiki_pages ORDER BY rowid').iterate()) {
        update.run(documentIndex(row.title, row.text), row.rowid);
      }
      db.exec('INSERT INTO wiki_index_versions(version) VALUES (1)');
    });
  }
  const baseUrl = settings.integrations.wiki.baseUrl;
  const source = baseUrl ? createHash('sha256').update(baseUrl.replace(/\/$/, '')).digest('hex') : '';
  const sources = db.prepare('SELECT DISTINCT source FROM wiki_pages LIMIT 2');
  const pageRow = db.prepare('SELECT * FROM wiki_pages WHERE source = ? AND id = ?');
  const cache = db.prepare(`
    INSERT INTO wiki_pages(source,id,title,text,version,synced_at,links,search_text) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(source,id) DO UPDATE SET title=excluded.title, text=excluded.text, version=excluded.version,
      synced_at=excluded.synced_at, links=excluded.links, search_text=excluded.search_text
    WHERE excluded.version >= wiki_pages.version
  `);
  const list = 'ORDER BY synced_at DESC, id LIMIT 50';
  const indexedSearch = db.prepare(`
    SELECT id, title, version, synced_at FROM wiki_pages JOIN wiki_search ON wiki_pages.rowid = wiki_search.rowid
    WHERE wiki_search MATCH ? AND source = ? ${list}
  `);
  const shortSearch = db.prepare(`
    SELECT id, title, version, synced_at FROM wiki_pages
      WHERE (instr(search_text, ?) OR instr(search_text, ?) OR instr(search_text, ?))
      AND source = ? ${list}
  `);
  const shortlinkRows = db.prepare(`
    SELECT p.code, s.page_id FROM wiki_page_shortlinks p
    LEFT JOIN wiki_shortlinks s ON s.source=p.source AND s.code=p.code
    WHERE p.source=? AND p.page_id=? ORDER BY p.code
  `);
  const deleteShortlinks = db.prepare('DELETE FROM wiki_page_shortlinks WHERE source=? AND page_id=?');
  const addShortlink = db.prepare('INSERT INTO wiki_page_shortlinks(source,page_id,code) VALUES (?,?,?)');
  const shortlinkTarget = db.prepare('SELECT page_id FROM wiki_shortlinks WHERE source=? AND code=?');
  const saveShortlink = db.prepare(`
    INSERT INTO wiki_shortlinks(source,code,page_id) VALUES (?,?,?)
    ON CONFLICT(source,code) DO UPDATE SET page_id=excluded.page_id
  `);
  const pageLinks = db.prepare('SELECT id, links FROM wiki_pages WHERE source = ? ORDER BY id');
  const count = db.prepare('SELECT count(*) AS total FROM wiki_pages WHERE source = ?');
  const rebuild = db.prepare("INSERT INTO wiki_search(wiki_search) VALUES ('rebuild')");

  function cacheSource() {
    if (source) return source;
    const saved = sources.all();
    if (saved.length > 1) {
      throw wikiError('WIKI_SOURCE_REQUIRED', '缓存包含多个 Wiki 站点，请配置要查看的 Wiki 地址。');
    }
    return saved[0]?.source ?? '';
  }

  function normalizeId(input) {
    const id = typeof input === 'string' ? input.trim() : Number.isSafeInteger(input) ? String(input) : '';
    if (!WIKI_PAGE_ID.test(id) || settings.redact(id) !== id) {
      throw wikiError('INVALID_INTEGRATION_INPUT', '请输入 Wiki 页面数字编号。');
    }
    return id;
  }

  function metadata(row) {
    return { id: row.id, title: settings.redact(row.title), version: row.version, syncedAt: row.synced_at };
  }

  function safeLinks(row) {
    return JSON.parse(row.links).filter((id) => settings.redact(id) === id);
  }

  function read(input) {
    const id = normalizeId(input);
    const row = pageRow.get(cacheSource(), id);
    if (!row) throw wikiError('WIKI_PAGE_NOT_FOUND', '本地缓存中没有此 Wiki 页面，请先同步。');
    return { ...metadata(row), text: settings.redact(row.text), links: safeLinks(row) };
  }

  function getShortlinks(id) {
    return shortlinkRows.all(cacheSource(), normalizeId(id))
      .filter((row) => settings.redact(row.code) === row.code)
      .map((row) => ({
        code: row.code,
        pageId: row.page_id && settings.redact(row.page_id) === row.page_id ? row.page_id : null,
      }));
  }

  async function sync(input, signal, minimumVersion = 0) {
    const page = await fetchWikiPage(settings, normalizeId(input), signal);
    if (page.version < minimumVersion && (pageRow.get(source, page.id)?.version ?? 0) < minimumVersion) {
      throw wikiError('WIKI_PAGE_VERSION', 'Wiki 正文版本低于空间目录版本，请重试。');
    }
    // Keep the content and its links together. A late older response cannot replace newer cached data.
    transaction(db, () => {
      const saved = cache.run(source, page.id, page.title, page.text, page.version, new Date().toISOString(),
        JSON.stringify(page.links), documentIndex(page.title, page.text));
      if (saved.changes) {
        deleteShortlinks.run(source, page.id);
        for (const code of page.shortLinks) addShortlink.run(source, page.id, code);
      }
    });
    return read(page.id);
  }

  function search(query) {
    if (typeof query !== 'string' || !query.trim() || query.length > 240 || query.includes('\0')) {
      throw wikiError('INVALID_INTEGRATION_INPUT', '请输入 1 到 240 个字符的 Wiki 搜索词。');
    }
    const phrase = normalizeText(query.trim());
    const scope = cacheSource();
    const variants = searchVariants(phrase);
    const rows = variants.every((term) => [...term].length >= 3)
      ? indexedSearch.all(variants.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR '), scope)
      : shortSearch.all(phrase, variants[1] ?? phrase, variants[2] ?? phrase, scope);
    return rows.filter((row) => settings.redact(row.id) === row.id).map(metadata);
  }

  function reindex() {
    const scope = cacheSource();
    rebuild.run();
    return { indexed: count.get(scope).total };
  }

  function checkLinks() {
    const pages = pageLinks.all(cacheSource()).filter((row) => settings.redact(row.id) === row.id);
    const ids = new Set(pages.map((row) => row.id));
    let checked = 0;
    const issues = [];
    for (const row of pages) {
      for (const targetId of safeLinks(row)) {
        checked++;
        if (!ids.has(targetId)) issues.push({ pageId: row.id, targetId, reason: 'NOT_CACHED' });
      }
      for (const link of getShortlinks(row.id)) {
        checked++;
        if (!link.pageId) issues.push({ pageId: row.id, code: link.code, reason: 'SHORT_LINK_UNRESOLVED' });
        else if (!ids.has(link.pageId)) issues.push({ pageId: row.id, code: link.code, targetId: link.pageId, reason: 'NOT_CACHED' });
      }
    }
    return { checked, issues };
  }

  return {
    sync, search, read, reindex, checkLinks, cacheSource, normalizeId, getShortlinks,
    cachedVersion: (id) => pageRow.get(cacheSource(), id)?.version ?? 0,
    getShortlinkTarget: (code) => shortlinkTarget.get(cacheSource(), code)?.page_id ?? null,
    saveShortlinkTarget: (code, id) => saveShortlink.run(source, code, id),
  };
}

module.exports = { createWiki, transaction };
