'use strict';

const { createHash, randomUUID } = require('node:crypto');

const TERMINAL_BATCHES = ['completed', 'cancelled'];
const ACTIVE_RUNS = ['queued', 'running'];
const LIMIT = 4;
const DEFAULT_RULE = {
  key: 'default', revision: 1, title: '全部通过', description: '全部用例和步骤均须通过。',
  minCasesPercent: 100, minStepsPercent: 100, allowFailed: false, enabled: true,
};
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const encode = value => JSON.stringify(value);
const now = () => new Date().toISOString();

function fail(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function integer(value, low, high, label) {
  if (!Number.isInteger(value) || value < low || value > high) fail(`${label}须为 ${low} 到 ${high} 之间的整数。`);
  return value;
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

function evaluate(manifest, rule) {
  const isBatch = manifest.kind === 'batch';
  const items = isBatch ? manifest.items : [{
    status: manifest.run.status,
    count: manifest.run.steps.length,
    attempts: [{ offset: 0, report: manifest.run }],
  }];
  const blockers = [];
  let casesPassed = 0;
  let steps = 0;
  let stepsPassed = 0;
  let casesFailed = 0;
  let casesUnknown = 0;
  let casesIncomplete = 0;
  const cases = items.map(item => {
    const passed = new Set();
    let unknown = item.status === 'unknown';
    for (const { offset, report } of item.attempts) {
      if (!report) continue;
      unknown ||= report.status === 'unknown';
      for (const [index, step] of report.steps.entries()) {
        if (step.status === 'passed' && offset + index < item.count) passed.add(offset + index);
        unknown ||= step.status === 'unknown';
      }
    }
    if (unknown) casesUnknown += 1;
    else if (item.status === 'passed' && passed.size === item.count) casesPassed += 1;
    else if (item.status === 'failed') casesFailed += 1;
    else casesIncomplete += 1;
    steps += item.count;
    stepsPassed += passed.size;
    return { name: item.name ?? manifest.run.name, status: item.status, steps: item.count, stepsPassed: passed.size };
  });
  if (!manifest.binding) blockers.push('缺少历史执行目标和环境绑定。');
  if (casesUnknown) blockers.push('存在结果未知的操作，需核对目标回执。');
  if (casesIncomplete) blockers.push('冻结范围内仍有未完成的用例。');
  if (casesFailed && !rule.allowFailed) blockers.push('规则要求所有用例无失败。');
  if (casesPassed * 100 < rule.minCasesPercent * items.length) blockers.push('用例通过率低于规则阈值。');
  if (stepsPassed * 100 < rule.minStepsPercent * steps) blockers.push('步骤通过率低于规则阈值。');
  return {
    passed: blockers.length === 0, blockers, rule,
    totals: { cases: items.length, casesPassed, casesFailed, casesUnknown, casesIncomplete, steps, stepsPassed }, cases,
  };
}

function createBatch({ db, settings, runner, plans, validate, audit = () => {}, baseUrl, adapterHash = '' }) {
  const target = new URL(baseUrl || settings.targetUrl);
  const bindingHash = sha(encode([settings.project, settings.environment, target.href, settings.allowWrites, adapterHash]));
  const binding = {
    project: settings.redact(settings.project), environment: settings.redact(settings.environment),
    target: settings.redact(target.href), hash: bindingHash,
  };
  db.exec(`
    CREATE TABLE IF NOT EXISTS batch_rules (
      key TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, createdAt TEXT NOT NULL,
      PRIMARY KEY (key, revision)
    );
    CREATE TABLE IF NOT EXISTS batch_jobs (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, snapshot TEXT NOT NULL,
      snapshotHash TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, note TEXT
    );
    CREATE TABLE IF NOT EXISTS batch_items (
      batchId TEXT NOT NULL REFERENCES batch_jobs(id), position INTEGER NOT NULL,
      name TEXT NOT NULL, revision INTEGER NOT NULL, spec TEXT NOT NULL,
      specHash TEXT NOT NULL, count INTEGER NOT NULL, writes INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending', note TEXT, planId TEXT UNIQUE REFERENCES plans(id),
      PRIMARY KEY (batchId, position)
    );
    CREATE TABLE IF NOT EXISTS batch_attempts (
      id INTEGER PRIMARY KEY, batchId TEXT NOT NULL, position INTEGER NOT NULL,
      offset INTEGER NOT NULL, cost INTEGER NOT NULL, runId TEXT UNIQUE REFERENCES public_test_runs(id),
      status TEXT NOT NULL DEFAULT 'running', startedAt TEXT NOT NULL, finishedAt TEXT,
      FOREIGN KEY (batchId,position) REFERENCES batch_items(batchId,position)
    );
    CREATE INDEX IF NOT EXISTS batch_attempts_job ON batch_attempts(batchId,position);
    CREATE TABLE IF NOT EXISTS batch_run_bindings (
      runId TEXT PRIMARY KEY REFERENCES public_test_runs(id), body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS batch_seals (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, sourceId TEXT NOT NULL, digest TEXT NOT NULL,
      body TEXT NOT NULL, createdAt TEXT NOT NULL, UNIQUE(kind,sourceId)
    );
    CREATE TABLE IF NOT EXISTS batch_recalculations (
      id TEXT PRIMARY KEY, sealId TEXT NOT NULL REFERENCES batch_seals(id),
      ruleKey TEXT NOT NULL, ruleRevision INTEGER NOT NULL, body TEXT NOT NULL, createdAt TEXT NOT NULL
    );
  `);
  db.prepare('INSERT OR IGNORE INTO batch_rules VALUES (?, ?, ?, ?)').run('default', 1, encode(DEFAULT_RULE), now());
  const latestRule = db.prepare('SELECT * FROM batch_rules WHERE key=? ORDER BY revision DESC LIMIT 1');
  const exactRule = db.prepare('SELECT * FROM batch_rules WHERE key=? AND revision=?');
  const getCase = db.prepare('SELECT * FROM cases WHERE name=?');
  const getPlan = db.prepare('SELECT id, actor, decidedAt, status, runId, targetOrigin FROM plans WHERE id=?');
  const planForRun = db.prepare('SELECT id, actor, decidedAt, status, runId, targetOrigin FROM plans WHERE runId=? LIMIT 1');
  const ownPlan = db.prepare('SELECT 1 FROM batch_items WHERE planId=?');
  const getJob = db.prepare('SELECT * FROM batch_jobs WHERE id=?');
  const jobItems = db.prepare(`
    SELECT batchId, position, name, revision, specHash, count, writes, offset, status, note, planId
    FROM batch_items WHERE batchId=? ORDER BY position
  `);
  const getItem = db.prepare('SELECT * FROM batch_items WHERE batchId=? AND position=?');
  const getAttempts = db.prepare('SELECT * FROM batch_attempts WHERE batchId=? ORDER BY id');
  const getSeal = db.prepare('SELECT * FROM batch_seals WHERE id=?');
  const sourceSeal = db.prepare('SELECT id,kind,sourceId,digest,createdAt FROM batch_seals WHERE kind=? AND sourceId=?');
  const updateJob = db.prepare('UPDATE batch_jobs SET status=?, note=?, updatedAt=? WHERE id=?');
  const updateItem = db.prepare('UPDATE batch_items SET status=?, note=?, offset=? WHERE batchId=? AND position=?');
  const newAttempt = db.prepare('INSERT INTO batch_attempts(batchId,position,offset,cost,startedAt,runId) VALUES (?,?,?,?,?,?)');
  const linkAttempt = db.prepare('UPDATE batch_attempts SET runId=? WHERE id=?');
  const finishAttempt = db.prepare('UPDATE batch_attempts SET status=?, finishedAt=? WHERE id=?');
  const findSpent = db.prepare('SELECT COALESCE(SUM(cost),0) AS total FROM batch_attempts WHERE batchId=?');
  const insertBinding = db.prepare('INSERT INTO batch_run_bindings VALUES (?,?)');
  const getBinding = db.prepare('SELECT body FROM batch_run_bindings WHERE runId=?');
  const active = new Map();
  let scheduled = false;
  let shutdown;
  let closing = false;

  function safeText(value, label, max) {
    if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value) ||
        settings.redact(value) !== value || /\b(?:password|token|secret|authorization|api[_-]?key)\s*[:=]/i.test(value)) {
      fail(`${label}包含无效内容或敏感信息。`);
    }
    return value.trim();
  }

  function ruleView(row) {
    return { ...JSON.parse(row.body), createdAt: row.createdAt };
  }

  function ruleFor(key, revision) {
    key ??= 'default';
    if (typeof key !== 'string') fail('规则标识无效。');
    if (revision !== undefined) integer(revision, 1, Number.MAX_SAFE_INTEGER, '规则版本');
    const row = revision === undefined ? latestRule.get(key) : exactRule.get(key, revision);
    if (!row) fail('未找到指定规则或版本。');
    return ruleView(row);
  }

  function saveRule(input) {
    const { key, revision, enabled = true, allowFailed = false } = input;
    if (typeof key !== 'string' || !/^[a-z][a-z0-9._-]{0,59}$/.test(key) ||
        typeof enabled !== 'boolean' || typeof allowFailed !== 'boolean') fail('规则标识或开关无效。');
    const title = safeText(input.title, '规则名称', 120);
    const description = safeText(input.description ?? '', '规则说明', 2000);
    if (!title) fail('请填写规则名称。');
    const minCasesPercent = integer(input.minCasesPercent, 0, 100, '用例通过率');
    const minStepsPercent = integer(input.minStepsPercent, 0, 100, '步骤通过率');
    if (key === 'default') fail('默认规则为内置规则，请使用新标识保存。');
    const result = transaction(db, () => {
      const current = latestRule.get(key);
      if ((revision ?? 0) !== (current?.revision ?? 0)) fail('规则版本已变化，请刷新后编辑。');
      const next = {
        key, revision: (current?.revision ?? 0) + 1,
        title, description, minCasesPercent, minStepsPercent, allowFailed, enabled,
      };
      db.prepare('INSERT INTO batch_rules VALUES (?, ?, ?, ?)').run(key, next.revision, encode(next), now());
      return ruleFor(key, next.revision);
    });
    audit('batch.rule.save', { key, revision: result.revision });
    return result;
  }

  function buildSelection(input) {
    const title = safeText(input.title, '批次名称', 160);
    if (!title) fail('请填写批次名称。');
    const { cases } = input;
    if (!Array.isArray(cases) || cases.length < 1 || cases.length > 200) fail('请选择 1 到 200 个已保存用例。');
    const concurrency = integer(input.concurrency ?? 1, 1, LIMIT, '批次并发');
    const budget = integer(input.budget ?? 1000, 1, 10000, '步骤预算');
    const rule = ruleFor(input.ruleKey, input.ruleRevision);
    if (!rule.enabled || !ruleView(latestRule.get(rule.key)).enabled) fail('所选规则已停用。');
    const seen = new Set();
    const items = cases.map(entry => {
      if (!entry || typeof entry.name !== 'string' || seen.has(entry.name)) fail('所选用例无效或重复。');
      seen.add(entry.name);
      const row = getCase.get(entry.name);
      if (!row || row.revision !== entry.revision) fail('所选用例已有新版本，请刷新后重新预检。');
      const spec = JSON.parse(row.spec);
      let writes;
      try {
        validate(spec, settings);
        ({ writes } = runner.validate(spec));
      } catch {
        fail('存在未通过验证的用例，请核对用例格式、目标配置和写入开关。');
      }
      return { name: row.name, revision: row.revision, spec: row.spec, specHash: sha(row.spec), count: spec.steps.length, writes };
    });
    const required = items.reduce((total, item) => total + item.count, 0);
    if (required > budget) fail('步骤预算须覆盖所选用例的全部步骤。');
    const safeItems = items.map(({ spec, ...item }) => item);
    const snapshot = { title, binding, concurrency, budget, rule, items: safeItems };
    return { items, snapshot, digest: sha(encode(snapshot)), required };
  }

  function requireJob(id) {
    const job = typeof id === 'string' && getJob.get(id);
    if (!job) fail('未找到所选批次。');
    return job;
  }

  function projectJob(job, includeReports = false) {
    const { id, title, status, snapshotHash, createdAt, updatedAt, note } = job;
    const attempts = new Map();
    for (const attempt of getAttempts.iterate(id)) {
      if (!attempts.has(attempt.position)) attempts.set(attempt.position, []);
      attempts.get(attempt.position).push(includeReports
        ? { ...attempt, report: attempt.runId ? runner.get(attempt.runId) ?? null : null }
        : attempt);
    }
    const items = jobItems.all(id).map(item => ({
      ...item, writes: Boolean(item.writes),
      plan: item.planId ? getPlan.get(item.planId) : null,
      attempts: attempts.get(item.position) ?? [],
    }));
    return {
      id, title, status, snapshot: JSON.parse(job.snapshot), snapshotHash, createdAt, updatedAt, note,
      items, spent: findSpent.get(id).total, sealId: sourceSeal.get('batch', id)?.id ?? null,
    };
  }

  function create(input) {
    const { items, snapshot, digest } = buildSelection(input);
    if (input.previewDigest !== digest) fail('执行范围已变化，请重新预检并确认。');
    const id = randomUUID();
    const createdAt = now();
    transaction(db, () => {
      db.prepare("INSERT INTO batch_jobs VALUES (?, ?, 'draft', ?, ?, ?, ?, NULL)")
        .run(id, snapshot.title, encode(snapshot), digest, createdAt, createdAt);
      const insert = db.prepare(`
        INSERT INTO batch_items(batchId,position,name,revision,spec,specHash,count,writes,planId)
        VALUES (?,?,?,?,?,?,?,?,?)
      `);
      for (const [position, item] of items.entries()) {
        const plan = item.writes ? plans.plan({ name: item.name, _revision: item.revision }) : null;
        insert.run(id, position, item.name, item.revision, item.spec, item.specHash, item.count, Number(item.writes), plan?.id ?? null);
      }
    });
    audit('batch.create', { id, cases: items.length, snapshotHash: digest });
    return projectJob(getJob.get(id));
  }

  function sealView({ body, ...metadata }) {
    return metadata;
  }

  function storeSeal(kind, sourceId, manifest) {
    const body = encode(manifest);
    const digest = sha(body);
    const id = randomUUID();
    const inserted = db.prepare('INSERT OR IGNORE INTO batch_seals VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, kind, sourceId, digest, body, now());
    if (inserted.changes) audit('batch.evidence.seal', { kind, sourceId, digest });
    return sourceSeal.get(kind, sourceId);
  }

  function seal(kind, id) {
    if (!['run', 'batch'].includes(kind) || typeof id !== 'string') fail('封存对象无效。');
    const existing = sourceSeal.get(kind, id);
    if (existing) return existing;
    if (kind === 'run') {
      const run = runner.get(id);
      if (!run || ACTIVE_RUNS.includes(run.status)) fail('仅可封存已结束的运行。');
      const row = getBinding.get(id);
      return storeSeal(kind, id, {
        version: 1, kind, binding: row ? JSON.parse(row.body) : null,
        rule: ruleFor('default', 1), run, plan: planForRun.get(id) ?? null,
      });
    }
    const job = requireJob(id);
    if (!TERMINAL_BATCHES.includes(job.status)) fail('仅可封存已完成或已取消的批次。');
    const { sealId, ...batch } = projectJob(job, true);
    return storeSeal(kind, id, {
      ...batch, version: 1, kind, binding: batch.snapshot.binding, rule: batch.snapshot.rule,
    });
  }

  function verifySeal({ id, digest }) {
    const row = typeof id === 'string' && getSeal.get(id);
    if (!row) fail('未找到所选证据。');
    const valid = row.digest === sha(row.body) && (digest === undefined || digest === row.digest);
    return { ...sealView(row), valid, manifest: valid ? JSON.parse(row.body) : null };
  }

  function recalculate(input) {
    const evidence = verifySeal(input);
    if (!evidence.valid) fail('证据摘要核对失败，已停止质量重算。');
    const rule = input.ruleKey === undefined && input.ruleRevision === undefined
      ? evidence.manifest.rule : ruleFor(input.ruleKey, input.ruleRevision);
    const report = evaluate(evidence.manifest, rule);
    const id = randomUUID();
    const createdAt = now();
    db.prepare('INSERT INTO batch_recalculations VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, evidence.id, rule.key, rule.revision, encode(report), createdAt);
    audit('batch.quality.recalculate', { id, sealId: evidence.id, rule: rule.key, revision: rule.revision, passed: report.passed });
    return { id, sealId: evidence.id, digest: evidence.digest, createdAt, ...report };
  }

  function listQuality({ id }) {
    if (typeof id !== 'string' || !getSeal.get(id)) fail('未找到所选证据。');
    return db.prepare(`SELECT id, createdAt, body FROM batch_recalculations WHERE sealId=? ORDER BY rowid DESC`)
      .all(id).map(({ id: reportId, createdAt, body }) => ({ id: reportId, sealId: id, createdAt, ...JSON.parse(body) }));
  }

  function changeItem(item, status, note = null, offset = item.offset) {
    updateItem.run(status, note, offset, item.batchId, item.position);
  }

  function changeJob(job, status, note = null) {
    if (job.status !== status || job.note !== note) {
      updateJob.run(status, note, now(), job.id);
      audit('batch.status', { id: job.id, previous: job.status, status });
    }
    if (TERMINAL_BATCHES.includes(status)) seal('batch', job.id);
  }

  function remainingSpec(item, offset = item.offset) {
    const spec = JSON.parse(item.spec);
    spec.steps = spec.steps.slice(offset);
    return spec;
  }

  function hasReadOnlyRemainder(item, offset = item.offset) {
    if (!item.writes) return true;
    if (offset < 1 || offset >= item.count) return false;
    try {
      return !runner.validate(remainingSpec(item, offset)).writes;
    } catch {
      return false;
    }
  }

  function settleAttempt(attempt, job, item) {
    let { runId } = attempt;
    const plan = item.planId ? getPlan.get(item.planId) : null;
    if (!runId && plan?.runId) {
      runId = plan.runId;
      linkAttempt.run(runId, attempt.id);
    }
    const report = runId ? runner.get(runId) : null;
    if (report && ACTIVE_RUNS.includes(report.status)) return;
    if (!report) {
      // The write plan is authoritative across the crash window around dispatch.
      if (plan?.status === 'approved') {
        finishAttempt.run('not-dispatched', now(), attempt.id);
        changeItem(item, 'pending');
      } else {
        const status = plan?.status === 'blocked' ? 'blocked' : 'unknown';
        finishAttempt.run(status, now(), attempt.id);
        changeItem(item, status, status === 'unknown'
          ? '无法确认原派发结果，请核对单计划与目标回执。'
          : '执行器保护已阻止派发，请检查原计划和历史写入。');
      }
      return;
    }
    const stopped = ['cancelled', 'interrupted'].includes(report.status);
    let offset = attempt.offset;
    for (const step of report.steps) {
      if (step.status !== 'passed') break;
      offset += 1;
    }
    let status = report.status;
    let note = null;
    if (stopped && job.status !== 'cancelling' && hasReadOnlyRemainder(item, offset)) {
      status = 'pending';
      note = '重新启动后将从首个未通过的步骤继续。';
    } else if (stopped && item.writes) {
      note = '单计划已消费，保留该次写入用例证据。';
    }
    finishAttempt.run(report.status, now(), attempt.id);
    changeItem(item, status, note, offset);
  }

  function finishJob(job) {
    const items = jobItems.all(job.id);
    if (items.some(item => item.status === 'running')) return;
    if (job.status === 'pausing') {
      changeJob(job, 'paused', '已保留完成和未开始的用例。');
    } else if (job.status === 'cancelling') {
      for (const item of items.filter(item => item.status === 'pending')) changeItem(item, 'cancelled');
      changeJob(job, 'cancelled');
    } else if (!items.some(item => item.status === 'pending')) {
      changeJob(job, 'completed');
    } else {
      changeJob(job, 'waiting', '尚有写入计划等待审批。');
    }
  }

  function selectTask() {
    const jobs = db.prepare("SELECT * FROM batch_jobs WHERE status IN ('queued','running','pausing','cancelling') ORDER BY rowid").all();
    for (const job of jobs) {
      if (['pausing', 'cancelling'].includes(job.status)) {
        finishJob(job);
        continue;
      }
      const snapshot = JSON.parse(job.snapshot);
      const items = jobItems.all(job.id);
      const pending = items.filter(item => item.status === 'pending');
      const count = items.filter(item => item.status === 'running').length;
      if (count >= snapshot.concurrency) continue;
      for (const item of pending) {
        const plan = item.planId ? getPlan.get(item.planId) : null;
        if (plan?.status === 'pending') continue;
        if (plan?.status === 'rejected') {
          changeItem(item, 'rejected', '审批人已拒绝此写入计划。');
          continue;
        }
        const mayRun = !item.writes || (item.offset === 0 && plan?.status === 'approved') ||
          (plan?.status === 'dispatched' && hasReadOnlyRemainder(getItem.get(job.id, item.position)));
        if (!mayRun) {
          changeItem(item, 'unknown', '写入计划状态无法安全继续，请核对原审批和回执。');
          continue;
        }
        if (findSpent.get(job.id).total + item.count - item.offset > snapshot.budget) {
          changeItem(item, 'blocked', '冻结的步骤预算已不足。');
          continue;
        }
        return { job, item: getItem.get(job.id, item.position), snapshot };
      }
      finishJob(job);
    }
    return null;
  }

  function dispatch({ job, item, snapshot }) {
    if (snapshot.binding.hash !== bindingHash || sha(job.snapshot) !== job.snapshotHash) {
      changeJob(job, 'paused', '执行绑定已变化或冻结范围校验失败。');
      return;
    }
    if (item.specHash !== sha(item.spec) || snapshot.items[item.position]?.specHash !== item.specHash) {
      changeItem(item, 'blocked', '冻结用例的摘要校验失败。');
      return;
    }
    changeJob(job, 'running');
    const writeDispatch = item.writes && item.offset === 0;
    let attemptId;
    function record(runId) {
      attemptId = newAttempt.run(job.id, item.position, item.offset, item.count - item.offset, now(), runId).lastInsertRowid;
      changeItem(item, 'running');
    }
    let runId;
    try {
      if (writeDispatch) {
        transaction(db, () => record(null));
        runId = plans.execute({ id: item.planId }).id;
        linkAttempt.run(runId, attemptId);
      } else {
        const spec = remainingSpec(item);
        validate(spec, settings);
        if (runner.validate(spec).writes) fail('冻结用例必须经过写入审批。');
        runId = runner.start(spec, record).id;
      }
    } catch (error) {
      const plan = writeDispatch ? getPlan.get(item.planId) : null;
      if (runId || plan?.runId || ['dispatching', 'unknown'].includes(plan?.status)) {
        if (!runId && plan?.runId) runId = plan.runId;
        if (!runId) {
          settleAttempt({ id: attemptId, runId: null, offset: item.offset }, job, item);
          return;
        }
      } else {
        transaction(db, () => {
          if (writeDispatch && attemptId) finishAttempt.run('blocked', now(), attemptId);
          changeItem(item, 'blocked', error.code === 'UNKNOWN_WRITE' ? '有相同操作的写入结果未知，请核对目标回执。'
            : '未派发，执行条件或单计划已变化，请检查冻结用例、凭据及执行记录。');
        });
        return;
      }
    }
    active.set(runId, { batchId: job.id, task: runner.wait(runId), position: item.position });
    audit('batch.dispatch', { id: job.id, position: item.position, runId, offset: item.offset });
  }

  function kick() {
    if (scheduled || closing) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closing) return;
      try {
        while (active.size < LIMIT) {
          const task = selectTask();
          if (!task) return;
          dispatch(task);
        }
      } catch {
        process.emitWarning('Unable to progress the batch queue.');
      }
    });
  }

  function reconcile(job) {
    const attempts = getAttempts.all(job.id).filter(attempt => attempt.status === 'running');
    transaction(db, () => {
      for (const attempt of attempts) settleAttempt(attempt, job, getItem.get(job.id, attempt.position));
    });
  }

  function settled(runId) {
    const entry = active.get(runId);
    active.delete(runId);
    try {
      if (entry) {
        const job = getJob.get(entry.batchId);
        reconcile(job);
        const item = getItem.get(entry.batchId, entry.position);
        if (item.status === 'pending' && job.status === 'running') changeJob(job, 'pausing', item.note);
      }
      seal('run', runId);
    } finally {
      kick();
    }
  }

  // The runner recovers individual runs before the batch service opens.
  for (const job of db.prepare("SELECT * FROM batch_jobs WHERE status IN ('queued','running','pausing','cancelling')").all()) {
    reconcile(job);
    if (job.status === 'cancelling' || !jobItems.all(job.id).some(item => item.status === 'pending')) finishJob(job);
    else changeJob(job, 'paused', '服务中断，已恢复检查点。请核对后继续。');
  }
  for (const { id } of db.prepare(`
    SELECT r.id FROM public_test_runs r WHERE r.status NOT IN ('queued','running')
    AND NOT EXISTS (SELECT 1 FROM batch_seals s WHERE s.kind='run' AND s.sourceId=r.id)
  `).all()) seal('run', id);
  for (const { id } of db.prepare(`
    SELECT b.id FROM batch_jobs b WHERE b.status IN ('completed','cancelled')
    AND NOT EXISTS (SELECT 1 FROM batch_seals s WHERE s.kind='batch' AND s.sourceId=b.id)
  `).all()) seal('batch', id);
  runner.observe({ queued: id => insertBinding.run(id, encode(binding)), settled });

  function queue(input, allowed) {
    const job = requireJob(input.id);
    if (!allowed.includes(job.status)) fail('此批次当前无法启动或继续，请刷新状态。');
    const snapshot = JSON.parse(job.snapshot);
    if (snapshot.binding.hash !== bindingHash || sha(job.snapshot) !== job.snapshotHash) fail('项目、环境、目标或执行配置已变化，请建立新批次。');
    changeJob(job, 'queued');
    kick();
    return projectJob(getJob.get(job.id));
  }

  function approve(input) {
    const job = requireJob(input.id);
    if (TERMINAL_BATCHES.includes(job.status) || job.status === 'cancelling') fail('批次已结束审批。');
    const position = integer(input.position, 0, 199, '用例位置');
    const item = getItem.get(job.id, position);
    if (!item?.planId || item.status !== 'pending') fail('该用例暂无待审批写入计划。');
    if (JSON.parse(job.snapshot).binding.hash !== bindingHash || sha(job.snapshot) !== job.snapshotHash) fail('执行环境或冻结范围已变化，请新建批次。');
    let plan;
    try {
      plan = plans.approve({ id: item.planId, by: input.by, decision: input.decision });
    } catch {
      fail('审批失败，请核对当前用例版本、审批状态和审批人。');
    }
    if (plan.status === 'rejected') changeItem(item, 'rejected', '审批人已拒绝此写入计划。');
    audit('batch.plan.decision', { batchId: job.id, planId: plan.id, status: plan.status, actor: plan.actor });
    kick();
    return projectJob(getJob.get(job.id));
  }

  function pause({ id }) {
    const job = requireJob(id);
    if (!['queued', 'running', 'waiting'].includes(job.status)) fail('仅可暂停已开始的批次。');
    changeJob(job, 'pausing', '停止派发，正在等待在途的运行结束。');
    finishJob(getJob.get(id));
    return projectJob(getJob.get(id));
  }

  function cancel({ id }) {
    const job = requireJob(id);
    if (TERMINAL_BATCHES.includes(job.status) || job.status === 'cancelling') fail('该批次已结束或正在取消。');
    changeJob(job, 'cancelling');
    for (const [runId, entry] of active) {
      if (entry.batchId === id) runner.cancel(runId);
    }
    finishJob(getJob.get(id));
    return projectJob(getJob.get(id));
  }

  const actions = {
    prepare(input) {
      const { snapshot, digest, required } = buildSelection(input);
      return { snapshot, digest, required };
    },
    create,
    list: ({ offset = 0 }) => db.prepare('SELECT * FROM batch_jobs ORDER BY rowid DESC LIMIT 200 OFFSET ?')
      .all(integer(offset, 0, Number.MAX_SAFE_INTEGER, '起始位置')).map(row => {
        const { snapshot, ...metadata } = row;
        const { binding, rule } = JSON.parse(snapshot);
        return { ...metadata, binding, rule };
      }),
    get: input => projectJob(requireJob(input.id), true),
    start: input => queue(input, ['draft']),
    pause,
    resume: input => queue(input, ['paused', 'waiting']),
    cancel,
    approve,
    saveRule,
    listRules: () => db.prepare('SELECT * FROM batch_rules ORDER BY key, revision DESC').all().map(ruleView),
    seal: input => sealView(seal(input.kind, input.id)),
    listSeals: ({ offset = 0 }) => db.prepare(`
      SELECT id,kind,sourceId,digest,createdAt FROM batch_seals ORDER BY rowid DESC LIMIT 200 OFFSET ?
    `).all(integer(offset, 0, Number.MAX_SAFE_INTEGER, '起始位置')),
    verifySeal,
    recalculate,
    listQuality,
  };

  return {
    call(action, input = {}) {
      if (closing) fail('批次服务正在关闭。');
      if (!Object.hasOwn(actions, action) || !input || typeof input !== 'object' || Array.isArray(input)) fail('批次操作或参数无效。');
      return actions[action](input);
    },
    ownsPlan: id => typeof id === 'string' && Boolean(ownPlan.get(id)),
    busy: () => active.size > 0 || Boolean(db.prepare("SELECT 1 FROM batch_jobs WHERE status IN ('queued','running','pausing','cancelling')").get()),
    close() {
      if (shutdown) return shutdown;
      closing = true;
      const tasks = [...active];
      shutdown = (async () => {
        for (const [id] of tasks) runner.interrupt(id);
        await Promise.all(tasks.map(([, { task }]) => task));
        for (const job of db.prepare("SELECT * FROM batch_jobs WHERE status IN ('queued','running','pausing','cancelling')").all()) {
          reconcile(job);
          if (job.status === 'cancelling' || !jobItems.all(job.id).some(item => item.status === 'pending')) finishJob(job);
          else changeJob(job, 'paused', '服务已关闭，继续前请核对冻结范围。');
        }
      })();
      return shutdown;
    },
  };
}

module.exports = { createBatch };
