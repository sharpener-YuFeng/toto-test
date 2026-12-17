'use strict';

const { randomUUID, createHash } = require('node:crypto');

function fail(message, code = 'PLAN_CONFLICT') {
  throw Object.assign(new Error(message), { code });
}

function createPlans(db, settings, runner, baseUrl, validate, adapterHash) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      name TEXT PRIMARY KEY, spec TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL,
      snapshot TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL,
      actor TEXT, decidedAt TEXT, runId TEXT, targetOrigin TEXT NOT NULL
    );
    UPDATE plans SET status='unknown' WHERE status='dispatching';
  `);
  if (
    !db
      .prepare('PRAGMA table_info(cases)')
      .all()
      .some((c) => c.name === 'revision')
  ) {
    db.exec('ALTER TABLE cases ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  }
  const getCase = db.prepare('SELECT * FROM cases WHERE name=?');
  const getPlan = db.prepare('SELECT * FROM plans WHERE id=?');
  const binding = [settings.project, settings.environment, baseUrl, settings.allowWrites, adapterHash];
  const fingerprint = (row) =>
    createHash('sha256')
      .update(JSON.stringify([binding, row.revision, row.spec]))
      .digest('hex');
  const view = ({ snapshot, ...rest }) => rest;
  function current(id, expected) {
    const plan = getPlan.get(id);
    if (!plan || plan.status !== expected) fail('计划不存在或状态已改变，请刷新后核对。');
    const row = getCase.get(plan.name);
    if (!row || plan.snapshot !== fingerprint(row)) fail('用例或执行环境已变更，请重新创建计划。');
    const spec = JSON.parse(row.spec);
    validate(spec, settings);
    runner.validate(spec);
    return { plan, spec };
  }
  function save(input) {
    const { _revision, ...spec } = input;
    const encoded = validate(spec, settings);
    runner.validate(spec);
    const old = getCase.get(spec.name);
    if (old ? old.revision !== _revision : _revision != null) {
      fail('用例版本已变更，请重新载入后保存。', 'CASE_CONFLICT');
    }
    if (old && old.spec !== encoded) {
      db.prepare('UPDATE cases SET spec=?,revision=revision+1 WHERE name=?').run(encoded, spec.name);
    } else if (!old) {
      db.prepare('INSERT INTO cases(name,spec) VALUES (?,?)').run(spec.name, encoded);
    }
    return { saved: true, case: { ...spec, _revision: getCase.get(spec.name).revision } };
  }
  function plan({ name, _revision }) {
    const row = getCase.get(name);
    if (!row || row.revision !== _revision) fail('请重新载入已保存用例。', 'CASE_CONFLICT');
    const spec = JSON.parse(row.spec);
    validate(spec, settings);
    runner.validate(spec);
    const id = randomUUID();
    db.prepare(
      `INSERT INTO plans(id,name,revision,snapshot,status,createdAt,targetOrigin)
                VALUES (?,?,?,?,'pending',?,?)`,
    ).run(id, name, row.revision, fingerprint(row), new Date().toISOString(), new URL(baseUrl).origin);
    return view(getPlan.get(id));
  }
  function importCatalog({ cases }) {
    if (!Array.isArray(cases) || !cases.length || cases.length > 200)
      fail('请选择 1 到 200 个用例。', 'INVALID_TEST_SPEC');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const candidate of cases) {
        // Imports always create new names. Revision numbers from another database carry no authority.
        if (!candidate || typeof candidate.name !== 'string' || candidate.name.trim() !== candidate.name)
          fail('用例名称无效。', 'INVALID_TEST_SPEC');
        const { _revision, ...spec } = candidate;
        if (getCase.get(spec.name)) fail('目录中有重名或已存在的用例，未导入任何记录。', 'CASE_CONFLICT');
        save(spec);
      }
      db.exec('COMMIT');
      return { imported: cases.length };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function approve({ id, by, decision }) {
    if (
      !['approve', 'reject'].includes(decision) ||
      typeof by !== 'string' ||
      !by.trim() ||
      by.length > 80 ||
      settings.redact(by) !== by
    )
      fail('请填写审批人和有效决定。');
    current(id, 'pending');
    db.prepare('UPDATE plans SET status=?,actor=?,decidedAt=? WHERE id=?').run(
      decision === 'approve' ? 'approved' : 'rejected',
      by.trim(),
      new Date().toISOString(),
      id,
    );
    return view(getPlan.get(id));
  }
  function execute({ id }) {
    const { spec } = current(id, 'approved');
    // Consume before dispatch. A crash in this window must never authorize a second attempt.
    const update = db.prepare('UPDATE plans SET status=?,runId=? WHERE id=?');
    update.run('dispatching', null, id);
    let run;
    try {
      run = runner.start(spec);
    } catch (error) {
      const refused = [
        'UNKNOWN_WRITE',
        'DUPLICATE_RUN',
        'INVALID_TEST_SPEC',
        'WRITE_DISABLED',
        'RUNNER_CLOSED',
      ].includes(error.code);
      update.run(refused ? 'blocked' : 'unknown', null, id);
      throw error;
    }
    update.run('dispatched', run.id, id);
    return run;
  }
  return {
    save,
    plan,
    approve,
    execute,
    importCatalog,
    list: () => db.prepare('SELECT * FROM plans ORDER BY rowid DESC').all().map(view),
    cases: () =>
      db
        .prepare('SELECT spec,revision FROM cases ORDER BY rowid')
        .all()
        .map((row) => ({ ...JSON.parse(row.spec), _revision: row.revision })),
  };
}

module.exports = { createPlans };
