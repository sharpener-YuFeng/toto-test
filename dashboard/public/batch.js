'use strict';

(() => {
  const labels = {
    draft: '待启动',
    queued: '排队中',
    running: '运行中',
    waiting: '待审批',
    pausing: '暂停中',
    paused: '已暂停',
    cancelling: '取消中',
    cancelled: '已取消',
    completed: '已汇总',
    pending: '未开始',
    approved: '已批准',
    rejected: '已拒绝',
    passed: '通过',
    failed: '失败',
    unknown: '结果未知',
    blocked: '已阻止',
    interrupted: '已中断',
    skipped: '已跳过',
    dispatched: '已派发',
    'not-dispatched': '未派发',
  };
  const status = (code) => labels[code] ?? code;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const value = (type, initial = '') => Object.assign(node('input'), { type, value: initial });
  const number = (initial, min, max) => Object.assign(value('number', initial), { min, max, required: true });

  function labeled(title, field) {
    const label = node('label');
    label.append(node('span', title), field);
    return label;
  }

  function selectOptions(select, rows, current = select.value) {
    select.replaceChildren(
      ...rows.map(([key, title]) => Object.assign(node('option', title), { value: key })),
    );
    if (rows.some(([key]) => key === current)) select.value = current;
  }

  function download(name, data) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    try {
      const link = Object.assign(node('a'), { href: url, download: name });
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  (window.TotoModules ??= {}).batch = async (root, api) => {
    const feedback = node('p');
    feedback.setAttribute('role', 'status');
    root.replaceChildren(node('h1', '全量测试'), feedback);
    const grid = node('div', undefined, 'module-grid');
    root.append(grid);
    function card(title) {
      const section = node('section', undefined, 'module-card module-stack');
      section.append(node('h2', title));
      grid.append(section);
      return section;
    }
    function button(title, action, type = 'outline') {
      const element = Object.assign(node('button', title, `button ${type}`), { type: 'button' });
      element.addEventListener('click', async () => {
        element.disabled = true;
        feedback.textContent = '';
        try {
          await action();
        } catch (error) {
          feedback.textContent = error.message || '操作失败。';
        } finally {
          element.disabled = false;
        }
      });
      return element;
    }

    let rules = [];
    let preview;
    let previewVersion = 0;
    let batchVersion = 0;
    let batchOffset = 0;
    let evidenceOffset = 0;
    let selectedBatch;
    let currentBatchStatus;
    let evidenceVersion = 0,
      qualityVersion = 0,
      listVersion = 0;
    const selection = card('批次范围');
    const batchName = value('text');
    const policy = node('select');
    const parallel = number(1, 1, 4);
    const budget = number(1000, 1, 10000);
    const caseList = node('fieldset', undefined, 'module-stack');
    const previewText = node('div');
    const createButton = button(
      '确认并创建批次',
      async () => {
        if (!preview) return;
        const job = await api('create', { ...preview.input, previewDigest: preview.result.digest });
        preview = undefined;
        previewText.textContent = '';
        createButton.hidden = true;
        batchOffset = 0;
        await refreshJobs(job.id);
      },
      'primary',
    );
    createButton.hidden = true;

    async function refreshCases() {
      const state = await api.state();
      const cases = state?.cases ?? [];
      const selected = new Set([...caseList.querySelectorAll('input:checked')].map((input) => input.value));
      caseList.replaceChildren(
        node('legend', `用例 · ${state?.config?.project ?? ''} / ${state?.config?.environment ?? ''}`),
      );
      for (const spec of cases) {
        const check = Object.assign(value('checkbox', spec.name), { checked: selected.has(spec.name) });
        check.dataset.revision = String(spec._revision);
        caseList.append(labeled(`${spec.name} · 第 ${spec._revision} 版`, check));
      }
    }

    selection.append(
      labeled('批次名称', batchName),
      labeled('质量规则', policy),
      labeled('并发用例数', parallel),
      labeled('步骤预算', budget),
      caseList,
      button('刷新用例', async () => {
        await refreshCases();
        selection.dispatchEvent(new Event('input'));
      }),
      button('全选', () => {
        for (const check of caseList.querySelectorAll('input')) check.checked = true;
        selection.dispatchEvent(new Event('input'));
      }),
      button('预检', async () => {
        const version = ++previewVersion;
        const cases = [...caseList.querySelectorAll('input:checked')].map((input) => ({
          name: input.value,
          revision: Number(input.dataset.revision),
        }));
        const rule = rules.find((item) => `${item.key}/${item.revision}` === policy.value);
        const input = {
          title: batchName.value,
          cases,
          concurrency: Number(parallel.value),
          budget: Number(budget.value),
          ruleKey: rule?.key,
          ruleRevision: rule?.revision,
        };
        const result = await api('prepare', input);
        if (version !== previewVersion || !root.isConnected) return;
        preview = { input, result };
        const { binding, items, rule: frozenRule } = result.snapshot;
        const plan = node('ul');
        plan.append(
          ...items.map((item) =>
            node(
              'li',
              `${item.name} · 第 ${item.revision} 版 · ${item.count} 步${item.writes ? ' · 须单独审批写入' : ''}`,
            ),
          ),
        );
        previewText.replaceChildren(
          node(
            'p',
            `${binding.project} / ${binding.environment} · ${binding.target} · ${items.length} 个用例、${result.required} 个步骤 · ${frozenRule.title}`,
          ),
          plan,
        );
        createButton.hidden = false;
      }),
      previewText,
      createButton,
    );
    selection.addEventListener('input', () => {
      previewVersion += 1;
      preview = undefined;
      previewText.replaceChildren();
      createButton.hidden = true;
    });

    const history = card('批次与审批');
    const jobSelect = node('select');
    const jobDetail = node('div', undefined, 'module-stack');
    const actor = value('text');
    actor.maxLength = 80;
    const jobBack = button('较新的批次', async () => {
      batchOffset = Math.max(0, batchOffset - 200);
      await refreshJobs();
    });
    const jobNext = button('较早的批次', async () => {
      batchOffset += 200;
      await refreshJobs();
    });
    history.append(
      labeled('批次', jobSelect),
      labeled('写入审批人', actor),
      button('刷新批次', () => refreshJobs()),
      jobBack,
      jobNext,
      jobDetail,
    );
    jobSelect.addEventListener('change', () => {
      listVersion++;
      selectedBatch = jobSelect.value;
      refreshJob().catch((error) => {
        feedback.textContent = error.message;
      });
    });

    async function refreshJobs(id = selectedBatch) {
      const request = ++listVersion;
      const jobs = await api('list', { offset: batchOffset });
      if (request !== listVersion || !root.isConnected) return;
      jobBack.hidden = batchOffset === 0;
      jobNext.hidden = jobs.length < 200;
      selectOptions(
        jobSelect,
        jobs.map((job) => [job.id, `${job.title} · ${status(job.status)} · ${job.createdAt}`]),
        id,
      );
      selectedBatch = jobSelect.value;
      await refreshJob();
    }

    async function refreshJob() {
      const version = ++batchVersion;
      const id = selectedBatch;
      if (!id) {
        jobDetail.replaceChildren(node('p', '暂无批次。'));
        return;
      }
      const job = await api('get', { id });
      if (version !== batchVersion || !root.isConnected) return;
      currentBatchStatus = job.status;
      const { snapshot, items } = job;
      const parts = [
        node(
          'p',
          `${status(job.status)} · 步骤预算已登记 ${job.spent} / ${snapshot.budget}${job.note ? ` · ${job.note}` : ''}`,
        ),
      ];
      const controls = node('div', undefined, 'module-row');
      const mutate =
        (action, input = {}) =>
        async () => {
          await api(action, { id, ...input });
          if (selectedBatch === id) await refreshJobs(id);
        };
      if (job.status === 'draft') controls.append(button('启动', mutate('start'), 'primary'));
      if (['paused', 'waiting'].includes(job.status))
        controls.append(button('继续', mutate('resume'), 'primary'));
      if (['queued', 'running', 'waiting'].includes(job.status))
        controls.append(button('暂停派发', mutate('pause')));
      if (!['completed', 'cancelled', 'cancelling'].includes(job.status))
        controls.append(button('取消批次', mutate('cancel')));
      if (job.sealId)
        controls.append(
          button('查看封存证据', async () => {
            evidenceOffset = 0;
            await refreshEvidence(job.sealId);
          }),
        );
      parts.push(controls);
      for (const item of items) {
        const row = node('details');
        const title = `${item.name} · ${status(item.status)}${item.plan ? ` · 审批${status(item.plan.status)}` : ''}`;
        row.append(node('summary', title));
        if (item.note) row.append(node('p', item.note));
        if (item.planId)
          row.append(
            node('p', `单计划 ${item.planId}${item.plan?.actor ? ` · 审批人 ${item.plan.actor}` : ''}`),
          );
        if (
          item.status === 'pending' &&
          item.plan?.status === 'pending' &&
          !['completed', 'cancelled', 'cancelling'].includes(job.status)
        ) {
          const decision = (decision) => async () =>
            mutate('approve', { position: item.position, by: actor.value, decision })();
          const actions = node('div', undefined, 'module-row');
          actions.append(button('批准写入', decision('approve')), button('拒绝写入', decision('reject')));
          row.append(actions);
        }
        for (const attempt of item.attempts) {
          const evidence = node('ol');
          evidence.start = attempt.offset + 1;
          evidence.append(
            ...(attempt.report?.steps ?? []).map((step) =>
              node('li', `${step.name} · ${status(step.status)}${step.detail ? ` · ${step.detail}` : ''}`),
            ),
          );
          row.append(node('p', `${attempt.runId ?? '未登记运行编号'} · ${status(attempt.status)}`), evidence);
        }
        parts.push(row);
      }
      const expanded = [...jobDetail.querySelectorAll('details')].map((item) => item.open);
      jobDetail.replaceChildren(...parts);
      [...jobDetail.querySelectorAll('details')].forEach((item, index) => {
        item.open = expanded[index] || false;
      });
    }

    const ruleCard = card('规则中心');
    const ruleSelect = node('select');
    const ruleKey = value('text');
    const ruleTitle = value('text');
    const ruleDescription = node('textarea');
    const minCases = number(100, 0, 100);
    const minSteps = number(100, 0, 100);
    const allowFailed = value('checkbox');
    const enabled = value('checkbox');
    const qualityRule = node('select');
    let revision = 0;
    ruleSelect.addEventListener('change', loadRule);
    function loadRule() {
      const rule = rules.find((item) => `${item.key}/${item.revision}` === ruleSelect.value);
      revision = rule?.revision ?? 0;
      ruleKey.value = rule?.key ?? '';
      ruleKey.readOnly = Boolean(rule);
      ruleTitle.value = rule?.title ?? '';
      ruleDescription.value = rule?.description ?? '';
      minCases.value = rule?.minCasesPercent ?? 100;
      minSteps.value = rule?.minStepsPercent ?? 100;
      allowFailed.checked = rule?.allowFailed ?? false;
      enabled.checked = rule?.enabled ?? true;
      saveRuleButton.hidden =
        rule?.key === 'default' ||
        Boolean(rule && rules.find((item) => item.key === rule.key).revision !== revision);
    }
    async function refreshRules(selected = ruleSelect.value) {
      rules = await api('listRules');
      const all = rules.map((rule) => [
        `${rule.key}/${rule.revision}`,
        `${rule.title} · ${rule.key} 第 ${rule.revision} 版${rule.enabled ? '' : ' · 已停用'}`,
      ]);
      const latest = new Map();
      for (const rule of rules) if (!latest.has(rule.key)) latest.set(rule.key, rule);
      selectOptions(
        policy,
        all.filter(([key]) =>
          [...latest.values()].some((rule) => rule.enabled && key === `${rule.key}/${rule.revision}`),
        ),
      );
      selectOptions(ruleSelect, [['', '创建规则'], ...all], selected);
      selectOptions(qualityRule, [['', '封存时的规则'], ...all]);
      loadRule();
    }
    const saveRuleButton = button(
      '保存新版本',
      async () => {
        const rule = await api('saveRule', {
          key: ruleKey.value,
          revision,
          title: ruleTitle.value,
          description: ruleDescription.value,
          minCasesPercent: Number(minCases.value),
          minStepsPercent: Number(minSteps.value),
          enabled: enabled.checked,
          allowFailed: allowFailed.checked,
        });
        await refreshRules(`${rule.key}/${rule.revision}`);
        feedback.textContent = `已保存第 ${rule.revision} 版。`;
      },
      'primary',
    );
    ruleCard.append(
      labeled('规则历史', ruleSelect),
      labeled('规则标识（小写字母开头）', ruleKey),
      labeled('规则名称', ruleTitle),
      labeled('规则说明', ruleDescription),
      labeled('最低用例通过率（%）', minCases),
      labeled('最低步骤通过率（%）', minSteps),
      labeled('允许失败用例参与阈值判断', allowFailed),
      labeled('启用此规则', enabled),
      saveRuleButton,
    );

    const evidence = card('封存证据与质量重算');
    const evidenceSelect = node('select');
    const expectedDigest = value('text');
    const evidenceOutput = node('div', undefined, 'module-stack');
    const qualityOutput = node('div', undefined, 'module-stack');
    const evidenceBack = button('较新的证据', async () => {
      evidenceOffset = Math.max(0, evidenceOffset - 200);
      await refreshEvidence('');
    });
    const evidenceNext = button('较早的证据', async () => {
      evidenceOffset += 200;
      await refreshEvidence('');
    });
    function evidenceId() {
      if (!evidenceSelect.value) throw new Error('请选择封存证据。');
      return evidenceSelect.value;
    }
    async function refreshEvidence(id = evidenceSelect.value) {
      const request = ++evidenceVersion;
      const records = await api('listSeals', { offset: evidenceOffset });
      if (request !== evidenceVersion || !root.isConnected) return;
      evidenceBack.hidden = evidenceOffset === 0;
      evidenceNext.hidden = records.length < 200;
      if (evidenceSelect.value !== id) {
        qualityVersion++;
        evidenceOutput.replaceChildren();
        qualityOutput.replaceChildren();
        expectedDigest.value = '';
      }
      const options = records.map((record) => [
        record.id,
        `${record.kind === 'batch' ? '批次' : '单次'} · ${record.createdAt} · ${record.sourceId}`,
      ]);
      if (id && !records.some((record) => record.id === id)) options.unshift([id, `封存证据 · ${id}`]);
      selectOptions(evidenceSelect, options, id);
      if (id && evidenceSelect.value === id) await checkEvidence();
    }
    async function checkEvidence() {
      const id = evidenceId();
      const request = ++evidenceVersion;
      const result = await api('verifySeal', { id, digest: expectedDigest.value.trim() || undefined });
      if (request !== evidenceVersion || evidenceSelect.value !== id || !root.isConnected) return null;
      evidenceOutput.replaceChildren(
        node('p', result.valid ? `SHA-256 校验通过 · ${result.digest}` : 'SHA-256 校验失败。'),
      );
      return result;
    }
    async function refreshQuality() {
      const request = ++qualityVersion;
      const id = evidenceId();
      const records = await api('listQuality', { id });
      if (request !== qualityVersion || evidenceSelect.value !== id || !root.isConnected) return;
      qualityOutput.replaceChildren(
        ...records.map((report) => {
          const detail = node('details');
          const { totals } = report;
          detail.append(
            node(
              'summary',
              `${report.createdAt} · ${report.passed ? '质量门通过' : '质量门未通过'} · ${report.rule.title} 第 ${report.rule.revision} 版`,
            ),
            node(
              'p',
              `用例 ${totals.casesPassed} / ${totals.cases}，步骤 ${totals.stepsPassed} / ${totals.steps}，失败 ${totals.casesFailed}，未知 ${totals.casesUnknown}，未完成 ${totals.casesIncomplete}`,
            ),
          );
          const lines = node('ul');
          lines.append(
            ...report.blockers.map((reason) => node('li', reason)),
            ...report.cases.map((item) =>
              node('li', `${item.name} · ${status(item.status)} · ${item.stepsPassed}/${item.steps} 步`),
            ),
          );
          detail.append(lines);
          return detail;
        }),
      );
      if (qualityOutput.firstElementChild) qualityOutput.firstElementChild.open = true;
    }
    expectedDigest.addEventListener('input', () => {
      evidenceVersion++;
      evidenceOutput.replaceChildren();
    });
    evidenceSelect.addEventListener('change', () => {
      evidenceVersion++;
      qualityVersion++;
      evidenceOutput.replaceChildren();
      qualityOutput.replaceChildren();
      expectedDigest.value = '';
    });
    evidence.append(
      labeled('证据', evidenceSelect),
      button('刷新证据', () => refreshEvidence()),
      evidenceBack,
      evidenceNext,
      labeled('预期 SHA-256（可选）', expectedDigest),
      button('校验证据', checkEvidence),
      button('下载封存 JSON', async () => {
        const checked = await checkEvidence();
        if (checked?.valid) download(`toto-evidence-${checked.id}.json`, checked);
      }),
      evidenceOutput,
      labeled('重算规则', qualityRule),
      button(
        '重算质量门',
        async () => {
          const rule = rules.find((item) => `${item.key}/${item.revision}` === qualityRule.value);
          await api('recalculate', {
            id: evidenceId(),
            digest: expectedDigest.value.trim() || undefined,
            ruleKey: rule?.key,
            ruleRevision: rule?.revision,
          });
          await refreshQuality();
        },
        'primary',
      ),
      button('查看重算历史', refreshQuality),
      qualityOutput,
    );

    await Promise.all([refreshCases(), refreshRules(), refreshJobs(), refreshEvidence()]);
    async function poll() {
      if (!root.isConnected) return;
      try {
        if (selectedBatch && ['queued', 'running', 'pausing', 'cancelling'].includes(currentBatchStatus))
          await refreshJob();
      } catch {
        // The user can retry with the refresh control after a connection loss.
      } finally {
        if (root.isConnected) setTimeout(poll, 2500);
      }
    }
    setTimeout(poll, 2500);
  };
})();
