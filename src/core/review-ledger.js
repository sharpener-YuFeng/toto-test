'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { fail } = require('./review-provider');
const { text, LEVELS } = require('./review-contract');

const STATES = {
  open: ['in_progress', 'resolved', 'closed'],
  in_progress: ['open', 'resolved', 'closed'],
  resolved: ['open', 'in_progress', 'closed'],
  closed: ['open'],
  merged: [],
};
const now = () => new Date().toISOString();
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, '');
const fingerprint = finding => createHash('sha256')
  .update(JSON.stringify([finding.category, normalize(finding.title), normalize(finding.quote)])).digest('hex');
const severityOrder = value => LEVELS.indexOf(value);

function createLedger(db, settings, transaction, audit) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_issues (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, severity TEXT NOT NULL, category TEXT NOT NULL,
      status TEXT NOT NULL, revision INTEGER NOT NULL, mergedInto TEXT, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS review_issues_updated ON review_issues(updatedAt DESC);
    CREATE TABLE IF NOT EXISTS review_issue_aliases (fingerprint TEXT PRIMARY KEY, issueId TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS review_issue_findings (
      findingId TEXT PRIMARY KEY, issueId TEXT NOT NULL, workflowId TEXT NOT NULL, finding TEXT NOT NULL, createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS review_issue_findings_owner ON review_issue_findings(issueId);
    CREATE TABLE IF NOT EXISTS review_issue_events (
      seq INTEGER PRIMARY KEY, issueId TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS review_issue_events_owner ON review_issue_events(issueId);
  `);
  const row = db.prepare('SELECT * FROM review_issues WHERE id=?');
  const alias = db.prepare('SELECT issueId FROM review_issue_aliases WHERE fingerprint=?');
  const event = (id, kind, detail) => db.prepare('INSERT INTO review_issue_events(issueId,kind,detail,createdAt) VALUES (?,?,?,?)')
    .run(id, kind, JSON.stringify(detail), now());
  const find = id => {
    const result = row.get(typeof id === 'string' ? id : '');
    if (!result) fail('问题不存在，请刷新台账。');
    return result;
  };
  const version = (id, revision) => {
    const result = find(id);
    if (result.revision !== revision) fail('问题已更新，请刷新后再操作。');
    return result;
  };
  function record(workflowId, findings) {
    return findings.map(finding => {
      const signature = fingerprint(finding);
      let existing = alias.get(signature);
      if (!existing) {
        const id = randomUUID();
        db.prepare("INSERT INTO review_issues VALUES (?,?,?,?,'open',1,NULL,?)")
          .run(id, finding.title, finding.severity, finding.category, now());
        db.prepare('INSERT INTO review_issue_aliases VALUES (?,?)').run(signature, id);
        existing = { issueId: id };
      } else {
        const previous = find(existing.issueId);
        const severity = severityOrder(finding.severity) < severityOrder(previous.severity) ? finding.severity : previous.severity;
        db.prepare('UPDATE review_issues SET revision=revision+1,severity=?,updatedAt=? WHERE id=?')
          .run(severity, now(), previous.id);
      }
      const result = { ...finding, issueId: existing.issueId };
      db.prepare('INSERT INTO review_issue_findings VALUES (?,?,?,?,?)')
        .run(finding.id, existing.issueId, workflowId, JSON.stringify(result), now());
      const contrary = ['resolved', 'closed'].includes(find(existing.issueId).status);
      event(existing.issueId, 'observed', { workflowId, findingId: finding.id, contrary });
      return result;
    });
  }
  function issueList(input) {
    const status = input.status ?? '';
    if (status && !Object.hasOwn(STATES, status)) fail('问题状态无效。');
    const offset = pageOffset(input);
    const total = db.prepare('SELECT count(*) AS total FROM review_issues WHERE (? = \'\' OR status=?)')
      .get(status, status).total;
    const items = db.prepare(`SELECT review_issues.*,
      (SELECT count(*) FROM review_issue_findings WHERE issueId=review_issues.id) AS observations,
      EXISTS (SELECT 1 FROM review_issue_events WHERE issueId=review_issues.id AND kind='observed'
        AND json_extract(detail,'$.contrary')=1 AND seq>coalesce(
          (SELECT max(seq) FROM review_issue_events WHERE issueId=review_issues.id AND kind IN ('follow','merged','received')),0)) AS contrary
      FROM review_issues WHERE (? = '' OR status=?) ORDER BY updatedAt DESC,id LIMIT 30 OFFSET ?`).all(status, status, offset);
    return { items, total, offset };
  }
  function issueGet(input) {
    const issue = find(input.id);
    const offset = pageOffset(input);
    const findings = db.prepare(`SELECT * FROM review_issue_findings WHERE issueId=?
      ORDER BY rowid DESC LIMIT 30 OFFSET ?`).all(issue.id, offset)
      .map(value => ({ ...value, finding: JSON.parse(value.finding) }));
    const history = db.prepare(`SELECT kind,detail,createdAt FROM review_issue_events WHERE issueId=?
      ORDER BY seq DESC LIMIT 30 OFFSET ?`).all(issue.id, offset)
      .map(value => ({ ...value, detail: JSON.parse(value.detail) }));
    return { issue, findings, history, offset };
  }
  function issueFollow(input) {
    const current = version(input.id, input.revision);
    if (!STATES[current.status].includes(input.status)) fail('当前状态不能转换为所选状态。');
    const actor = text(input.actor, 80, settings, '处理人');
    const reason = text(input.reason, 1000, settings, '跟进说明');
    transaction(() => {
      db.prepare('UPDATE review_issues SET status=?,revision=revision+1,updatedAt=? WHERE id=?')
        .run(input.status, now(), current.id);
      event(current.id, 'follow', { actor, reason, from: current.status, to: input.status });
      audit('review.issue.follow', { id: current.id, status: input.status, actor });
    });
    return issueGet(input);
  }
  function issueMerge(input) {
    const source = version(input.id, input.revision);
    const target = version(input.targetId, input.targetRevision);
    if (source.id === target.id || [source.status, target.status].includes('merged')) fail('请选择两个不同的未合并问题。');
    const actor = text(input.actor, 80, settings, '处理人');
    const reason = text(input.reason, 1000, settings, '合并依据');
    transaction(() => {
      db.prepare("UPDATE review_issues SET status='merged',mergedInto=?,revision=revision+1,updatedAt=? WHERE id=?")
        .run(target.id, now(), source.id);
      const severity = severityOrder(source.severity) < severityOrder(target.severity) ? source.severity : target.severity;
      db.prepare('UPDATE review_issues SET severity=?,revision=revision+1,updatedAt=? WHERE id=?').run(severity, now(), target.id);
      db.prepare('UPDATE review_issue_aliases SET issueId=? WHERE issueId=?').run(target.id, source.id);
      db.prepare('UPDATE review_issues SET mergedInto=? WHERE mergedInto=?').run(target.id, source.id);
      db.prepare('UPDATE review_issue_findings SET issueId=? WHERE issueId=?').run(target.id, source.id);
      event(source.id, 'merged', { targetId: target.id, actor, reason });
      event(target.id, 'received', { sourceId: source.id, actor, reason });
      if (['resolved', 'closed'].includes(target.status)) event(target.id, 'observed', { sourceId: source.id, contrary: true });
      audit('review.issue.merge', { id: source.id, targetId: target.id, actor });
    });
    return issueGet(input);
  }
  return { record, issueList, issueGet, issueFollow, issueMerge };
}

function pageOffset(input) {
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) fail('分页位置无效。');
  return offset;
}

module.exports = { createLedger, pageOffset };
