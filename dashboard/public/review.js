'use strict';

(() => {
  const KINDS = {
    'ai-test': 'AI 测试工作流',
    'document-review': '产品文档检测',
    'document-recheck': '文档修复复查',
    'jira-review': 'Jira 自动检查',
    'jira-supplement': 'Jira 补充报告',
  };
  const STATES = {
    queued: '排队中', running: '处理中', waiting: '待提交阶段结果', completed: '已完成',
    cancelled: '已取消', failed: '失败', interrupted: '已中断',
    open: '待跟进', in_progress: '处理中', resolved: '已解决', closed: '已关闭', merged: '已合并',
    pending: '待审批', approved: '已批准', rejected: '已拒绝', dispatched: '已派发', blocked: '已阻止', unknown: '结果待核实',
  };
  const STAGES = { design: '测试设计', draft: '生成用例', verify: '执行器验证', findings: '文档或 Jira 检查',
    recheck: '修复复查', collect: '冻结 Jira 来源', supplement: '补充分析', report: '汇总报告' };
  const LEVELS = { critical: '严重', major: '主要', minor: '次要' };
  const REPAIRS = { fixed: '已修复', unresolved: '尚未修复', insufficient: '证据不足' };
  const DECISIONS = { accepted: '接受报告', needs_information: '补充资料' };
  const ATTACHMENTS = { analyzed: '已分析', metadata: '已记录', skipped: '已跳过', unavailable: '无法读取' };
  const EVENTS = { queued: '入队', running: '处理中', waiting: '等待提交', completed: '已完成',
    stage_started: '开始阶段', stage_completed: '阶段通过', failed: '失败', interrupted: '中断', cancelled: '取消',
    retry: '续跑', observed: '新证据', follow: '更新状态', merged: '合并至', received: '接收合并',
    report_decision: '报告决定', case_saved: '保存用例', case_planned: '创建执行计划',
    case_approved: '计划审批', case_executed: '派发用例' };
  const FORMATS = {
    design: { title: '', scenarios: [{ name: '', sourceId: '', quote: '', expected: '' }], gaps: [] },
    draft: { name: '', steps: [{ type: 'api', path: '', expectStatus: 200 }] },
    findings: { findings: [{ title: '', category: 'ambiguous', severity: 'major', sourceId: '', quote: '', reason: '', suggestion: '' }], questions: [] },
    supplement: { findings: [], questions: [], answers: [{ questionNumber: 1, sourceId: '', quote: '', conclusion: '' }] },
    recheck: { repairs: [{ findingId: '', status: 'insufficient', reason: '' }] },
  };

  function node(tag, value, options = {}) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    Object.assign(element, options);
    return element;
  }
  const box = (className, ...children) => {
    const item = node('div', undefined, { className });
    item.append(...children);
    return item;
  };
  const output = value => node('pre', value, { className: 'module-output' });
  const json = value => output(JSON.stringify(value, null, 2));
  function button(label, fn, primary = false) {
    const element = node('button', label, { type: 'button', className: 'button ' + (primary ? 'primary' : 'outline') });
    element.addEventListener('click', fn);
    return element;
  }
  function select(options, label) {
    const field = node('select', undefined, { name: label });
    for (const [value, caption] of Object.entries(options)) field.append(node('option', caption, { value }));
    return field;
  }
  function labeled(label, control) {
    const element = node('label');
    control.setAttribute('aria-label', label);
    element.append(node('span', label), control);
    return element;
  }
  function field(placeholder = '', required = false, multiline = false) {
    return node(multiline ? 'textarea' : 'input', undefined,
      { placeholder, required, ...(multiline ? { rows: 5 } : { type: 'text' }) });
  }
  function fold(label, ...children) {
    const details = node('details');
    details.append(node('summary', label), ...children);
    return details;
  }
  function download(result) {
    const bytes = result.encoding === 'base64' ? Uint8Array.from(atob(result.content), char => char.charCodeAt(0)) : result.content;
    const url = URL.createObjectURL(new Blob([bytes], { type: result.type }));
    const anchor = node('a', undefined, { href: url, download: result.filename });
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function caption(item) {
    return (KINDS[item.kind] || '') + ' · ' + item.title + ' · ' + (STATES[item.status] || item.status);
  }
  function history(items) {
    return fold('处理记录', ...items.map(item => {
      const { stage, actor, reason, message, status, to, targetId, sourceId, decision, planId, runId, workflowId, contrary } = item.detail;
      return node('p', [item.createdAt, EVENTS[item.kind] || item.kind, STAGES[stage], actor, reason,
        message, STATES[status], STATES[to], DECISIONS[decision], targetId, sourceId, planId, runId, workflowId,
        contrary ? '关闭后出现新证据' : ''].filter(Boolean).join(' · '));
    }));
  }

  window.TotoModules.review = async (root, api) => {
    let panel = 'workflows';
    let offset = 0;
    let selected = null;
    let filter = '';
    let generation = 0;
    let timer;
    let actionPending = false;
    const banner = node('p');
    banner.setAttribute('role', 'status');
    const view = box('module-stack');
    function say(message) { if (root.isConnected) banner.textContent = message; }
    function route(nextPanel, id = null) {
      if (panel !== nextPanel) filter = '';
      panel = nextPanel;
      selected = id;
      offset = 0;
      void render();
    }
    function localButton(label, fn, primary = false) {
      return button(label, event => {
        event.currentTarget.disabled = true;
        const element = event.currentTarget;
        void act(fn).finally(() => { element.disabled = false; });
      }, primary);
    }
    async function act(fn) {
      if (actionPending) return;
      const token = generation;
      actionPending = true;
      clearTimeout(timer);
      say('');
      try { await fn(token); }
      catch (error) { if (token === generation) say(error.message); }
      finally { actionPending = false; }
    }
    function form(caption, children, fn) {
      const element = node('form', undefined, { className: 'module-stack' });
      const submit = node('button', caption, { type: 'submit', className: 'button primary' });
      element.append(...children, submit);
      element.addEventListener('submit', event => {
        event.preventDefault();
        submit.disabled = true;
        void act(fn).finally(() => { submit.disabled = false; });
      });
      return element;
    }
    function poll() {
      clearTimeout(timer);
      if (root.isConnected) timer = setTimeout(() => { if (!actionPending && root.isConnected) void render(); }, 1800);
    }
    function startFor(parent) {
      const types = parent
        ? parent.kind === 'document-review' ? { 'document-recheck': KINDS['document-recheck'] } :
          { 'jira-supplement': KINDS['jira-supplement'] }
        : { 'ai-test': KINDS['ai-test'], 'document-review': KINDS['document-review'], 'jira-review': KINDS['jira-review'] };
      const current = select(types, 'kind');
      const mode = select({ ai: '自动 AI', manual: '手工提交' }, 'mode');
      const title = field('需求或文档标题');
      const raw = field('粘贴正文、测试需求或补充证据', false, true);
      const version = field('例如 2.3');
      const ids = field('用空格或逗号分隔');
      const key = field('例如 DEMO-123');
      const includeImages = node('input', undefined, { type: 'checkbox' });
      const documents = box('module-stack', labeled('标题', title), labeled('正文', raw),
        labeled('文档版本（可选）', version), labeled('已同步 Wiki 页面编号（可选）', ids));
      const jira = box('module-stack', labeled('Jira 问题编号', key),
        labeled('将图片附件发给已配置模型做文字转录', includeImages));
      const visibility = () => {
        const isJira = current.value === 'jira-review';
        documents.hidden = isJira;
        jira.hidden = !isJira;
        key.required = isJira;
        includeImages.disabled = mode.value === 'manual';
        if (includeImages.disabled) includeImages.checked = false;
      };
      current.addEventListener('change', visibility);
      mode.addEventListener('change', visibility);
      visibility();
      return form(parent ? '加入处理队列' : '创建工作流', [
        labeled('类型', current), labeled('处理模式', mode), documents, jira,
        node('p', '自动 AI 会将选定来源发给已配置模型。手工模式在相同阶段提交 JSON。'),
      ], async token => {
        const kind = current.value;
        const input = {
          kind, mode: mode.value, parentId: parent?.id, key: key.value, includeImages: includeImages.checked,
          documents: raw.value.trim() ? [{ title: title.value, text: raw.value, version: version.value }] : [],
          wikiIds: ids.value.split(/[\s,，]+/).filter(Boolean),
        };
        const result = await api('start', input);
        if (token === generation) route('workflows', result.workflow.id);
      });
    }
    function pages(result, refresh) {
      const indicators = box('module-row', node('span', '共 ' + result.total + ' 项'));
      if (offset > 0) indicators.append(button('上一页', () => { offset = Math.max(0, offset - 30); refresh(); }));
      if (offset + 30 < result.total) indicators.append(button('下一页', () => { offset += 30; refresh(); }));
      return indicators;
    }
    async function workflowList(token) {
      const result = await api('list', { kind: filter, offset });
      if (token !== generation) return;
      const kinds = select({ '': '全部类型', ...KINDS }, 'kind');
      kinds.value = filter;
      kinds.addEventListener('change', () => { filter = kinds.value; offset = 0; void render(); });
      const list = box('module-stack', labeled('工作流类型', kinds),
        button('刷新队列', () => void render()), pages(result, () => void render()));
      for (const item of result.items) {
        list.append(box('module-card', node('h3', caption(item)), node('p', item.updatedAt),
          button('查看工作流', () => route('workflows', item.id))));
      }
      if (!result.items.length) list.append(node('p', '暂无工作流。'));
      view.replaceChildren(box('module-grid', box('module-card', node('h2', '新建工作流'), startFor()), list));
    }
    function findings(report, repairMap) {
      return box('module-stack', node('p', '检查发现 ' + report.findings.length + ' 项'),
        ...report.findings.map(item => {
          const repair = repairMap?.get(item.id);
          const card = box('module-card', node('h3', item.title),
            node('p', [LEVELS[item.severity], item.sourceTitle || item.sourceId, '第 ' + item.line + ' 行'].join(' · ')),
            node('blockquote', item.quote), node('p', item.reason), node('p', '修复建议　' + item.suggestion),
            node('p', '证据编号　' + item.id));
          if (repair) card.append(node('p', REPAIRS[repair.status] + ' · ' + repair.reason), node('blockquote', repair.quote || ''));
          if (item.issueId) card.append(button('查看台账问题', () => route('issues', item.issueId)));
          return card;
        }),
        ...report.questions.map((item, index) => box('module-card', node('h3', (index + 1) + '. ' + item.question),
          node('p', '待核依据　' + item.reason))),
        ...(report.answers ?? []).map(item => box('module-card', node('h3', '补充结论 · ' + item.question),
          node('p', item.conclusion), node('blockquote', item.quote), node('p', '来源 ' + item.sourceId))));
    }
    function reportPane(workflow, report, children) {
      const severity = select({ '': '全部级别', ...LEVELS }, 'severity');
      const format = select({ pdf: 'PDF', json: 'JSON', html: 'HTML' }, 'format');
      const pane = box('module-stack', node('h3', '报告与证据'),
        form('下载报告', [box('module-row', labeled('级别', severity), labeled('格式', format))], async token => {
          const result = await api('export', { id: workflow.id, format: format.value, severities: severity.value ? [severity.value] : undefined });
          if (token === generation) download(result);
        }),
        findings(report, new Map((report.repairs ?? []).map(item => [item.findingId, item]))));
      if (children.length) pane.append(fold('复查与补充报告', ...children.map(item =>
        button(caption(item), () => route('workflows', item.id)))));
      if (workflow.kind === 'document-review' && report.findings.length) {
        pane.append(fold('发起修订复查', startFor(workflow)));
      }
      if (['jira-review', 'jira-supplement'].includes(workflow.kind)) {
        const decision = select(DECISIONS, 'decision');
        const actor = field('处理人', true);
        const reason = field('处理依据', true);
        pane.append(fold('新建补充报告', startFor(workflow)));
        pane.append(fold('记录报告决定', form('保存决定', [
          labeled('决定', decision), labeled('处理人', actor), labeled('处理依据', reason),
        ], async token => {
          await api('confirm', { id: workflow.id, actor: actor.value, decision: decision.value, reason: reason.value });
          if (token === generation) await render();
        })));
      }
      return pane;
    }
    function casePane(details) {
      const { workflow, artifacts, plan } = details;
      const id = workflow.id;
      const saved = details.history.find(item => item.kind === 'case_saved');
      const name = field(artifacts.draft.name, true);
      name.value = artifacts.draft.name;
      const pane = box('module-card', node('h3', '已验证用例'), json(artifacts.draft));
      const perform = (operation, payload) => async token => {
        await api(operation, { id, ...payload() });
        if (token === generation) await render();
      };
      if (!saved) pane.append(form('保存用例', [labeled('用例名称', name)], perform('saveCase', () => ({ name: name.value }))));
      else pane.append(node('p', '已保存 ' + saved.detail.name + ' · 版本 ' + saved.detail.revision));
      if (saved && (!plan || plan.status === 'rejected')) {
        pane.append(localButton('创建执行计划', perform('planCase', () => ({}))));
      }
      if (!plan) return pane;
      pane.append(node('p', '执行计划 · ' + STATES[plan.status] + ' · ' + plan.targetOrigin));
      if (plan.status === 'pending') {
        const actor = field('审批人', true);
        const decision = select({ approve: '批准', reject: '拒绝' }, 'decision');
        pane.append(form('提交审批决定', [labeled('审批人', actor), labeled('决定', decision)],
          perform('approveCase', () => ({ planId: plan.id, actor: actor.value, decision: decision.value }))));
      }
      if (plan.status === 'approved') pane.append(localButton('执行已批准用例',
        perform('executeCase', () => ({ planId: plan.id })), true));
      if (plan.runId) pane.append(node('p', '运行编号 ' + plan.runId + '。可在运行记录中查看结果。'));
      return pane;
    }
    async function workflowDetail(token) {
      const details = await api('get', { id: selected });
      if (token !== generation) return;
      const { workflow, input, artifacts, children } = details;
      const back = button('返回工作流队列', () => route('workflows'));
      const controls = box('module-row', back, button('刷新', () => void render()));
      const id = workflow.id;
      const op = (action, stageResult) => async currentToken => {
        await api(action, { id, ...stageResult?.() });
        if (currentToken === generation) await render();
      };
      if (['queued', 'running', 'waiting'].includes(workflow.status)) controls.append(localButton('取消工作流', op('cancel')));
      if (['failed', 'interrupted', 'cancelled'].includes(workflow.status)) controls.append(localButton('从当前阶段续跑', op('retry')));
      const content = box('module-stack', controls, node('h2', caption(workflow)),
        node('p', [workflow.stage && STAGES[workflow.stage], workflow.step + '/' + workflow.totalSteps + ' 阶段已完成', workflow.model].filter(Boolean).join(' · ')));
      if (workflow.error) content.append(node('p', workflow.error));
      const sources = artifacts.collect?.sources ?? input.sources ?? [];
      if (sources.length) content.append(fold('冻结来源', ...sources.map(source =>
        fold(source.id + ' · ' + source.title + (source.truncated ? ' · 已截取' : ''), output(source.text)))));
      if (artifacts.collect) {
        content.append(fold('附件分析',
          node('p', '附件 ' + artifacts.collect.attachments.length + ' 项 · 未纳入附件 ' +
            artifacts.collect.omittedAttachments + ' 项 · 未纳入评论 ' + artifacts.collect.omittedComments + ' 条'),
          ...artifacts.collect.attachments.map(item => {
            const card = box('module-row', node('p', [item.name, ATTACHMENTS[item.status], item.note].filter(Boolean).join(' · ')));
            if (item.original) card.append(localButton('下载冻结图片', async currentToken => {
              const file = await api('attachment', { id, attachmentId: item.id });
              if (currentToken === generation) download(file);
            }));
            return card;
          })));
      }
      if (input.baseline) content.append(fold('原报告依据', node('p', input.baseline.reportId), findings(input.baseline)));
      if (artifacts.design) content.append(fold('测试设计与覆盖缺口', json(artifacts.design)));
      if (artifacts.verify?.ready) content.append(casePane(details));
      if (artifacts.verify && !artifacts.verify.ready) content.append(node('p', artifacts.verify.reason));
      if (artifacts.report) content.append(reportPane(workflow, artifacts.report, children));
      if (workflow.status === 'waiting') {
        const value = field('输入 JSON', true, true);
        value.value = JSON.stringify(FORMATS[workflow.stage], null, 2);
        content.append(box('module-card', node('h3', '提交阶段结果'),
          node('p', '证据需逐字引用冻结来源。请填写来源编号、证据原文以及判断依据。'),
          form('验证并进入下一阶段', [labeled('阶段 JSON', value)], op('submit', () => {
            let result;
            try { result = JSON.parse(value.value); }
            catch { throw new Error('输入需符合 JSON 格式。'); }
            return { stage: workflow.stage, result };
          }))));
      }
      content.append(history(details.history));
      view.replaceChildren(content);
      if (['queued', 'running'].includes(workflow.status)) poll();
    }
    async function issuesList(token) {
      const result = await api('issueList', { offset, status: filter });
      if (token !== generation) return;
      const states = select({ '': '全部状态', open: STATES.open, in_progress: STATES.in_progress,
        resolved: STATES.resolved, closed: STATES.closed, merged: STATES.merged }, 'status');
      states.value = filter;
      states.addEventListener('change', () => { filter = states.value; offset = 0; void render(); });
      const list = box('module-stack', labeled('问题状态', states), pages(result, () => void render()));
      for (const item of result.items) list.append(box('module-card', node('h3', item.title),
        node('p', [LEVELS[item.severity], STATES[item.status], '观测 ' + item.observations + ' 次',
          item.contrary && '关闭或解决后出现新证据'].filter(Boolean).join(' · ')), button('查看跟进', () => route('issues', item.id))));
      if (!result.items.length) list.append(node('p', '暂无问题。'));
      view.replaceChildren(list);
    }
    async function issueDetail(token) {
      const { issue, findings: records, history: events } = await api('issueGet', { id: selected, offset });
      if (token !== generation) return;
      const content = box('module-stack', button('返回问题台账', () => route('issues')), node('h2', issue.title),
        node('p', [LEVELS[issue.severity], STATES[issue.status], '编号 ' + issue.id].join(' · ')));
      if (issue.mergedInto) content.append(button('查看合并后的问题', () => route('issues', issue.mergedInto)));
      else {
        const stateChoices = {
          open: { in_progress: STATES.in_progress, resolved: STATES.resolved, closed: STATES.closed },
          in_progress: { open: STATES.open, resolved: STATES.resolved, closed: STATES.closed },
          resolved: { open: STATES.open, in_progress: STATES.in_progress, closed: STATES.closed },
          closed: { open: '重新打开' },
        };
        const state = select(stateChoices[issue.status], 'status');
        const actor = field('处理人', true);
        const reason = field('变更依据及后续动作', true, true);
        const target = field('目标问题编号', true);
        const mergeActor = field('处理人', true);
        const mergeReason = field('说明证据为什么指向同一问题', true, true);
        content.append(fold('更新跟进状态', form('保存跟进', [
          labeled('新状态', state), labeled('处理人', actor), labeled('处理说明', reason),
        ], async currentToken => {
          await api('issueFollow', { id: issue.id, revision: issue.revision, status: state.value, actor: actor.value, reason: reason.value });
          if (currentToken === generation) await render();
        })));
        content.append(fold('合并重复问题', form('合并至目标问题', [
          labeled('目标问题编号', target), labeled('处理人', mergeActor), labeled('合并依据', mergeReason),
        ], async currentToken => {
          const id = target.value.trim();
          const destination = await api('issueGet', { id });
          if (currentToken !== generation) return;
          await api('issueMerge', { id: issue.id, revision: issue.revision, targetId: id,
            targetRevision: destination.issue.revision, actor: mergeActor.value, reason: mergeReason.value });
          if (currentToken === generation) route('issues', id);
        })));
      }
      content.append(node('h3', '来源观测'), ...records.map(item => box('module-card',
        node('h4', item.finding.title), node('blockquote', item.finding.quote), node('p', item.finding.reason),
        button('查看来源报告', () => route('workflows', item.workflowId)))));
      content.append(history(events));
      if (offset > 0) content.append(button('上一页', () => { offset -= 30; void render(); }));
      if (events.length === 30 || records.length === 30) content.append(button('下一页', () => { offset += 30; void render(); }));
      view.replaceChildren(content);
    }
    async function render() {
      clearTimeout(timer);
      const token = ++generation;
      if (!root.isConnected) return;
      try {
        if (panel === 'issues') await (selected ? issueDetail(token) : issuesList(token));
        else await (selected ? workflowDetail(token) : workflowList(token));
      } catch (error) { if (token === generation) say(error.message); }
    }
    root.replaceChildren(node('h1', '工作流与问题台账'), box('module-row',
      button('工作流', () => route('workflows')), button('问题台账', () => route('issues'))), banner, view);
    await render();
  };
})();
