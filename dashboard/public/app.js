'use strict';

const byId = (id) => document.getElementById(id);
const pages = ['overview', 'cases', 'runs', 'evidence', 'settings'];
window.TotoModules = Object.create(null);
const moduleNames=['projects','logs','batch','knowledge','review'];
const scripts=new Map();
const groupId=new URLSearchParams(location.search).get('group')||'default';
let groupRevision;
function moduleScript(name){
  if(name==='logs')name='projects';
  if(!scripts.has(name)) scripts.set(name,new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='./'+name+'.js';
    script.onload=resolve;
    script.onerror=()=>{scripts.delete(name);reject(new Error('模块加载失败，请刷新页面。'))};
    document.head.append(script);
  }));
  return scripts.get(name);
}
async function openModule(name,root){
  try{
    const api=(action,input={})=>{
      if(!root.isConnected)throw new Error('已离开此页面');
      return request(name,{body:{action,input}});
    };
    api.state=()=>request('state');
    api.plans=()=>request('plans');
    api.groupId=groupId;
    await moduleScript(name);
    if(groupId!=='default'&&!groupRevision)await api.state();
    if(root.isConnected)await window.TotoModules[name](root,api);
  }catch(e){if(root.isConnected)root.replaceChildren(element('p','problem',e.message))}
}
const statusLabels = new Map(Object.entries({
  pending: '待执行', queued: '排队中', running: '执行中', passed: '通过', failed: '失败',
  cancelled: '已取消', interrupted: '已中断', unknown: '结果未知', skipped: '已跳过'
}));
const activeStatuses = new Set(['queued', 'running']);
const commonStepFields = new Set(['type', 'name', 'timeoutMs']);
const stepFields = new Map([
  ['api', new Set(['path', 'method', 'contains', 'expectStatus', 'headers', 'body'])],
  ['browser', new Set(['path', 'selector', 'contains', 'expectStatus', 'actions'])]
]);
const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const tools = {
  ai: { name: 'AI', label: '待验证的需求', action: '生成用例', example: '例如：校验 API 返回 200，并检查页面标题包含 Toto' },
  jira: { name: 'Jira', label: 'Jira 问题编号', action: '读取问题', example: '例如：DEMO-123' },
  wiki: { name: 'Wiki', label: 'Wiki 页面 ID', action: '读取页面', example: '例如：123456' }
};
const wikiActions = new Map([
  ['search', { label: '搜索关键词', action: '检索缓存', example: '例如：业务规则' }],
  ['read', { label: '缓存页面 ID', action: '读取缓存', example: '例如：123456' }],
  ['sync', { label: 'Wiki 页面 ID', action: '同步页面', example: '例如：123456' }],
  ['reindex', { action: '重建索引' }],
  ['checkLinks', { action: '检查链接' }]
]);
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

let state = { config: {}, cases: [], runs: [] };
let loaded = false;
let page = 'overview';
let navigation = 0;
let selectedRun = null;
let renderedEvidence = null;
let selectedCase = null;
let selectedRevision;
let originalCase = {};
let dirty = false;
let editorBusy = false;
let lockedControls = [];
let pendingPlan = null;
let decidingPlan = false;
let poll = null;
let mutations = 0;
let candidate = null;
const cancelling = new Set();
const integrationDrafts = new Map();
const originalSteps = new WeakMap();

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = String(value);
  return node;
}

function button(text, className, onClick) {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function message(node, text) {
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
}

function notify(text, error = false) {
  const node = byId('notice');
  node.classList.toggle('is-error', error);
  message(node, text);
}

async function request(endpoint, { body, signal } = {}) {
  const headers={'X-Toto-Group':groupId};
  if(groupRevision)headers['X-Toto-Revision']=String(groupRevision);
  const response = await fetch(`/api/${endpoint}`, body === undefined ? { signal, headers, cache: 'no-store' } : {
    method: 'POST', headers: { ...headers,'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`服务响应格式异常（HTTP ${response.status}）`);
  }
  if (!response.ok || result?.error) {
    throw Object.assign(new Error(result?.error || `请求失败（HTTP ${response.status}）`), { status: response.status });
  }
  if(endpoint==='state'&&result.config?.groupRevision){
    if(groupRevision&&groupRevision!==result.config.groupRevision)throw new Error('项目配置已更新，请重新加载以免在错误目标上运行。');
    groupRevision=result.config.groupRevision;
  }
  return result;
}

function invalidatePoll() {
  const previous = poll;
  poll = null;
  previous?.abort();
}

async function refresh(restart = false) {
  if (mutations || (poll && !restart)) return;
  invalidatePoll();
  const controller = new AbortController();
  poll = controller;
  const timeout = setTimeout(() => controller.abort(), 9000);
  byId('refresh').disabled = true;
  try {
    const result = await request('state', { signal: controller.signal });
    if (poll !== controller) return;
    if (!result || !Array.isArray(result.cases) || !Array.isArray(result.runs) || !result.config) {
      throw new Error('状态数据缺少必要字段');
    }
    const configChanged = !loaded || JSON.stringify(state.config) !== JSON.stringify(result.config);
    const casesChanged = !loaded || JSON.stringify(state.cases) !== JSON.stringify(result.cases);
    const runsChanged = !loaded || JSON.stringify(state.runs) !== JSON.stringify(result.runs);
    state = result;
    loaded = true;
    for (const id of cancelling) {
      if (!state.runs.some((run) => run.id === id && activeStatuses.has(run.status))) cancelling.delete(id);
    }
    byId('connection-dot').className = 'connection-dot connected';
    message(byId('connection-label'), '服务已连接');
    message(byId('state-error'), '');
    if (configChanged) renderConfig();
    if (casesChanged) renderLibrary();
    if (runsChanged) renderRuns();
  } catch (error) {
    if (poll !== controller) return;
    byId('connection-dot').className = 'connection-dot offline';
    message(byId('connection-label'), '连接异常');
    const reason = controller.signal.aborted ? '请求超时' : error.message;
    message(byId('state-error'), `未能刷新工作台，${reason}${loaded ? '。当前显示上次读取的状态。' : '。'}`);
    if (!loaded) {
      for (const id of ['recent-runs', 'all-runs', 'case-library', 'evidence']) {
        replaceRegion(byId(id), empty('状态读取失败，请刷新后重试。'));
      }
      byId('configuration').setAttribute('aria-busy', 'false');
    }
  } finally {
    clearTimeout(timeout);
    if (poll === controller) {
      poll = null;
      byId('refresh').disabled = false;
    }
  }
}

async function mutate(operation) {
  mutations += 1;
  invalidatePoll();
  byId('refresh').disabled = true;
  try {
    return await operation();
  } finally {
    mutations -= 1;
    if (!mutations) refresh();
  }
}

function parseRoute() {
  navigation += 1;
  const [name, ref] = window.location.hash.slice(1).split('/');
  if (name === 'main-content') return;
  page = pages.includes(name)||moduleNames.includes(name) ? name : 'overview';
  const host=byId('module-host');
  host.replaceChildren();
  if(moduleNames.includes(page)){
    const section=element('section','page module-stack');
    host.append(section);
    openModule(page,section);
  }
  if (page === 'evidence') {
    try { selectedRun = ref ? decodeURIComponent(ref) : null; } catch { selectedRun = ref; }
  }
  for (const name of pages) byId(`page-${name}`).hidden = name !== page;
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (page === 'evidence' && loaded) renderEvidence();
}

function empty(text) {
  return element('p', 'empty', text);
}

function replaceRegion(region, node) {
  region.replaceChildren(node);
  region.setAttribute('aria-busy', 'false');
}

function renderConfig() {
  const { host, port, uiPort, project, environment, allowWrites, targetConfigured, integrations, targetOrigin } = state.config;
  byId('project-label').textContent = project || 'Toto';
  message(byId('environment-label'), environment || '');
  const entries = [
    ['项目', project], ['环境', environment], ['服务地址', host], ['服务端口', port], ['界面端口', uiPort],
    ['被测目标', targetOrigin || (targetConfigured === false ? '内置示例' : '未提供')],
    ['允许写入', typeof allowWrites === 'boolean' ? (allowWrites ? '是' : '否') : '未提供'],
    ...Object.entries(tools).map(([key, tool]) => [tool.name, integrations?.[key]?.configured ? '已配置' : '未配置'])
  ];
  const config = byId('configuration');
  config.replaceChildren(...entries.flatMap(([label, value]) => [
    element('dt', '', label), element('dd', '', value ?? '未提供')
  ]));
  config.setAttribute('aria-busy', 'false');
  renderIntegration();
}

function runStatus(status) {
  const className = statusLabels.has(status) ? `badge ${status}` : 'badge';
  return element('span', className, statusLabels.get(status) || status || '未提供');
}

function runTime(value) {
  if (!value) return element('span', 'time', '—');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return element('span', 'time', String(value));
  const node = element('time', 'time', dateFormatter.format(date));
  node.dateTime = date.toISOString();
  return node;
}

function sortedRuns() {
  return [...state.runs].sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt));
}

function renderTable(regionId, runs, emptyText, label) {
  const region = byId(regionId);
  if (!runs.length) {
    replaceRegion(region, empty(emptyText));
    return;
  }
  const focus = region.contains(document.activeElement) ? document.activeElement.dataset.action : null;
  const wrapper = element('div', 'table-scroll');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', label);
  const table = element('table', 'run-table');
  wrapper.append(table);
  const header = table.createTHead().insertRow();
  for (const name of ['用例', '状态', '提交时间', '操作']) {
    const cell = element('th', '', name);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  let nextFocus;
  for (const run of runs) {
    const row = body.insertRow();
    row.insertCell().textContent = run.name || '未命名用例';
    row.insertCell().append(runStatus(run.status));
    row.insertCell().append(runTime(run.createdAt));
    const actions = row.insertCell();
    const report = element('a', 'text-link', '查看证据');
    report.href = `#evidence/${encodeURIComponent(run.id)}`;
    report.dataset.action = `report:${run.id}`;
    report.setAttribute('aria-label', `查看 ${run.name || '此用例'} 的执行证据`);
    actions.append(report);
    if (report.dataset.action === focus) nextFocus = report;
    if (activeStatuses.has(run.status)) {
      const working = cancelling.has(run.id);
      const cancel = button(working ? '正在取消…' : '取消', 'button danger compact', () => cancelRun(run));
      cancel.setAttribute('aria-label', `取消 ${run.name || '此用例'} 的执行`);
      cancel.dataset.action = `cancel:${run.id}`;
      cancel.disabled = working;
      actions.append(cancel);
      if (cancel.dataset.action === focus) nextFocus = working ? report : cancel;
    }
  }
  replaceRegion(region, wrapper);
  nextFocus?.focus({ preventScroll: true });
}

function renderAllRuns() {
  if (!loaded) return;
  const filter = byId('run-filter').value;
  const runs = sortedRuns().filter(({ status }) => filter === 'all' ||
    (filter === 'active' ? activeStatuses.has(status) : status === filter));
  renderTable('all-runs', runs, filter === 'all' ? '尚无运行记录。' : '所选状态下没有运行记录。', '全部运行');
}

function renderRuns() {
  const runs = sortedRuns();
  byId('count-total').textContent = runs.length;
  byId('count-active').textContent = runs.filter(({ status }) => activeStatuses.has(status)).length;
  byId('count-passed').textContent = runs.filter(({ status }) => status === 'passed').length;
  byId('count-failed').textContent = runs.filter(({ status }) => status === 'failed').length;
  renderTable('recent-runs', runs.slice(0, 5), '尚无运行记录。运行用例后可在这里查看进度。', '最近运行');
  renderAllRuns();
  renderEvidence(runs);
}

async function cancelRun(run) {
  if (cancelling.has(run.id)) return;
  if (!window.confirm(`取消「${run.name}」的此次运行？已发出的操作可能仍会完成，请在报告中核对结果。`)) return;
  cancelling.add(run.id);
  renderRuns();
  try {
    const result = await mutate(() => request('cancel', { body: { id: run.id } }));
    if (result?.cancelled === true) {
      notify(`已提交取消请求，等待「${run.name}」更新状态。`);
    } else {
      cancelling.delete(run.id);
      notify(`「${run.name}」当前无法取消，请查看最新运行状态。`, true);
    }
  } catch (error) {
    cancelling.delete(run.id);
    notify(`取消请求失败，${error.message}`, true);
  } finally {
    renderRuns();
  }
}

function downloadReport(run) {
  downloadJson(run,`toto-report-${String(run.id).replace(/[^a-z0-9_-]/gi, '_')}.json`);
}

byId('export-cases').onclick=()=>{
  if(loaded)downloadJson({cases:state.cases.map(({_revision,...spec})=>spec)},'toto-cases.json');
};
byId('import-cases').onclick=()=>byId('catalog-file').click();
byId('catalog-file').onchange=async event=>{
  const file=event.target.files[0];
  event.target.value='';
  if(!file)return;
  try{
    if(file.size>2097152)throw new Error('文件超过 2 MiB。');
    const body=JSON.parse(await file.text());
    if(!Array.isArray(body?.cases))throw new Error('需要含 cases 数组的 JSON 文件。');
    if(!confirm('将向当前项目导入 '+body.cases.length+' 条用例。重名会取消整批导入，不会执行。'))return;
    const result=await mutate(()=>request('catalog',{body}));
    notify('已导入 '+result.imported+' 条用例。');
  }catch(error){notify(error instanceof SyntaxError?'JSON 文件格式错误。':error.message,true)}
};

function downloadJson(value,filename) {
  const file = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = element('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderEvidence(runs = sortedRuns()) {
  const select = byId('evidence-run');
  const evidence = byId('evidence');
  const run = runs.find(({ id }) => String(id) === selectedRun) || (selectedRun == null ? runs[0] : null);
  const options = runs.map(({ id, name, status }) => new Option(`${name} · ${statusLabels.get(status) || status}`, id));
  if (!run) options.unshift(new Option(selectedRun ? '正在等待此运行的记录' : '暂无运行记录', ''));
  select.replaceChildren(...options);
  select.disabled = !runs.length;
  select.value = run?.id ?? '';
  const fingerprint = JSON.stringify([run, selectedRun]);
  if (fingerprint === renderedEvidence) return;
  renderedEvidence = fingerprint;
  if (!run) {
    replaceRegion(evidence, empty(selectedRun ? '尚未读取到此运行。可以等候自动刷新，或选择其他运行。' : '暂无可查看的执行证据。'));
    return;
  }
  const meta = element('div', 'evidence-meta');
  meta.append(element('strong', '', run.name), runStatus(run.status), runTime(run.createdAt),
    button('下载报告 JSON', 'button outline compact', () => downloadReport(run)), element('code', '', `运行 ID ${run.id}`));
  const steps = element('ol', 'evidence-steps');
  for (const [index, result] of (run.steps || []).entries()) {
    const item = element('li');
    const heading = element('div', 'result-heading');
    const number = element('span', 'result-number', index + 1);
    number.setAttribute('aria-hidden', 'true');
    heading.append(number, element('strong', '', result.name || `步骤 ${index + 1}`), runStatus(result.status));
    item.append(heading);
    if (result.detail !== undefined && result.detail !== null && result.detail !== '') {
      const detail = typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail, null, 2);
      const output = element('pre', '', detail);
      output.tabIndex = 0;
      output.setAttribute('aria-label', `步骤 ${index + 1} 的执行详情`);
      item.append(output);
    }
    steps.append(item);
  }
  const content = document.createDocumentFragment();
  content.append(meta, steps.children.length ? steps : empty('此运行暂未记录步骤结果。'));
  replaceRegion(evidence, content);
}

function renderLibrary() {
  renderEditorStatus();
  const library = byId('case-library');
  if (!state.cases.length) {
    replaceRegion(library, empty('尚未保存用例。'));
    return;
  }
  const list = element('ul', 'case-list');
  for (const item of state.cases) {
    const row = element('li');
    const edit = button('', '', () => {
      if (confirmReplacement()) setCase(item, item.name);
    });
    edit.disabled = editorBusy;
    edit.setAttribute('aria-pressed', String(item.name === selectedCase));
    edit.append(element('strong', '', item.name), element('small', '', `${item.steps.length} 个步骤`));
    row.append(edit);
    list.append(row);
  }
  replaceRegion(library, list);
}

function confirmReplacement() {
  if (editorBusy) return false;
  return !dirty || window.confirm('当前用例有未保存的修改。要替换编辑器中的内容吗？');
}

function renderEditorStatus() {
  const latest = state.cases.find((item) => item.name === selectedCase);
  const changed = loaded && selectedCase && (!latest || latest._revision !== selectedRevision);
  byId('editor-status').textContent = changed ? '库中版本已更新，点选该用例可重新载入' :
    dirty ? '有未保存的修改' : selectedCase ? '已保存用例' : '新用例';
}

function markDirty() {
  if (editorBusy) return;
  dirty = true;
  renderEditorStatus();
}

function setCase(item, savedName = null, modified = false) {
  const { _revision, ...spec } = item || {};
  const { name, steps, data } = spec;
  selectedCase = savedName;
  selectedRevision = savedName && Number.isInteger(_revision) ? _revision : undefined;
  originalCase = spec;
  dirty = modified;
  byId('case-name').value = name || '';
  byId('case-data').value = JSON.stringify(data || {}, null, 2);
  byId('case-steps').replaceChildren();
  if (steps?.length) steps.forEach((step) => appendStep(step));
  else appendStep();
  renderEditorStatus();
  if (loaded) renderLibrary();
  message(byId('case-error'), '');
}

function stepInput(field, label, value, placeholder = '', multiline = false) {
  const input = element(multiline ? 'textarea' : 'input');
  if (multiline) input.rows = 2;
  input.dataset.field = field;
  input.value = value ?? '';
  input.placeholder = placeholder;
  const container = element('label', 'field');
  container.append(element('span', '', label), input);
  return container;
}

function appendStep(step = {}) {
  const container = element('div', 'step');
  const heading = element('div', 'step-heading');
  const actions = element('div');
  const up = button('上移', 'button outline compact', () => moveStep(container, -1));
  const down = button('下移', 'button outline compact', () => moveStep(container, 1));
  const remove = button('删除', 'button danger compact', () => {
    if (byId('case-steps').children.length === 1) return;
    const next = container.nextElementSibling || container.previousElementSibling;
    container.remove();
    refreshStepOrder();
    markDirty();
    next.querySelector('[data-field="type"]').focus();
  });
  actions.append(up, down, remove);
  heading.append(element('span', 'step-number'), actions);

  const kind = element('label', 'field');
  const type = element('select');
  type.dataset.field = 'type';
  type.append(new Option('API 检查', 'api'), new Option('浏览器检查', 'browser'), new Option('扩展适配器', 'adapter'));
  const modeled = stepFields.get(step.type || 'api');
  type.value = modeled ? step.type || 'api' : 'adapter';
  kind.append(element('span', '', '步骤类型'), type);
  const modeledValue = (field) => modeled?.has(field) ? step[field] : undefined;
  const path = stepInput('path', '路径', modeledValue('path'), '/demo/api');
  const selector = stepInput('selector', 'CSS 选择器', modeledValue('selector'), 'h1');
  const method = stepInput('method', 'HTTP 方法', modeledValue('method'), 'GET');
  const contains = stepInput('contains', '应包含的内容', modeledValue('contains'), 'Toto');
  const code = stepInput('expectStatus', '预期 HTTP 状态码', modeledValue('expectStatus'), '200');
  const adapterType = stepInput('adapterType', '适配器类型', modeled ? '' : step.type);
  const otherFields = Object.fromEntries(Object.entries(step).filter(([key]) => !commonStepFields.has(key) && !modeled?.has(key)));
  const extra = stepInput('extra', '其他参数 JSON', Object.keys(otherFields).length ? JSON.stringify(otherFields, null, 2) : '', '{}', true);
  const more = element('details', 'step-options');
  const jsonInput = (field, label, placeholder) => stepInput(field, label,
    modeledValue(field) === undefined ? '' : JSON.stringify(modeledValue(field), null, 2), placeholder, true);
  const headers = jsonInput('headers', '请求头 JSON', '{}');
  const body = jsonInput('body', '请求体 JSON', '{}');
  const browserActions = jsonInput('actions', '浏览器操作 JSON', '[{"type":"click","selector":"button"}]');
  browserActions.classList.add('browser-actions');
  browserActions.append(element('small', 'field-help', '可填写 1–50 个操作。click 使用 selector，fill 使用 selector 和 value，assertText 使用 selector 和 contains。也可填写 CSS 选择器进行单次检查。'));
  more.append(element('summary', '', '更多选项'), stepInput('name', '步骤名称', step.name),
    stepInput('timeoutMs', '超时毫秒数', step.timeoutMs), headers, body, extra);
  more.open = Object.keys(otherFields).length > 0 || [step.name, step.timeoutMs, modeledValue('headers'), modeledValue('body')].some((value) => value !== undefined);
  function updateType() {
    const browser = type.value === 'browser';
    const adapter = type.value === 'adapter';
    adapterType.hidden = !adapter;
    adapterType.lastElementChild.disabled = !adapter;
    adapterType.lastElementChild.required = adapter;
    selector.hidden = !browser;
    selector.lastElementChild.disabled = !browser;
    browserActions.hidden = !browser;
    browserActions.querySelector('textarea').disabled = !browser;
    for (const field of [method, headers, body]) {
      field.hidden = browser || adapter;
      field.lastElementChild.disabled = browser || adapter;
    }
    for (const field of [path, contains, code]) {
      field.hidden = adapter;
      field.lastElementChild.disabled = adapter;
    }
    path.lastElementChild.required = !adapter;
    path.lastElementChild.placeholder = browser ? '/demo' : '/demo/api';
  }
  type.addEventListener('change', updateType);
  updateType();
  container.append(heading, kind, adapterType, path, selector, method, contains, code, browserActions, more);
  if (step.type) {
    const inputs = new Map(Array.from(container.querySelectorAll('[data-field]'), (input) => [input.dataset.field, input.value]));
    originalSteps.set(container, { step, inputs });
  }
  byId('case-steps').append(container);
  refreshStepOrder();
  return type;
}

function moveStep(step, direction) {
  const adjacent = direction < 0 ? step.previousElementSibling : step.nextElementSibling;
  if (!adjacent) return;
  if (direction < 0) adjacent.before(step);
  else adjacent.after(step);
  refreshStepOrder();
  step.querySelector('[data-field="type"]').focus();
  markDirty();
}

function refreshStepOrder() {
  const steps = byId('case-steps').children;
  byId('add-step').disabled = steps.length >= 100;
  for (const [index, step] of Array.from(steps).entries()) {
    step.querySelector('.step-number').textContent = `步骤 ${index + 1}`;
    const [up, down, remove] = step.querySelectorAll('.step-heading button');
    up.disabled = index === 0;
    down.disabled = index === steps.length - 1;
    remove.disabled = steps.length === 1;
    for (const action of [up, down, remove]) action.setAttribute('aria-label', `${action.textContent}步骤 ${index + 1}`);
  }
}

function parseJson(value, label) {
  try { return JSON.parse(value); } catch { throw new Error(`${label}必须是有效的 JSON。`); }
}

function parseObject(value, label) {
  const data = parseJson(value.trim() || '{}', label);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${label}必须是 JSON 对象。`);
  return data;
}

function readStep(node, index) {
  const get = (field) => node.querySelector(`[data-field="${field}"]`).value;
  const original = originalSteps.get(node);
  if (original && [...original.inputs].every(([field, value]) => value === get(field))) return original.step;
  const adapter = get('type') === 'adapter';
  const modeled = stepFields.get(get('type'));
  const otherFields = parseObject(get('extra'), `步骤 ${index + 1} 的其他参数`);
  const customFields = Object.fromEntries(Object.entries(otherFields).filter(([key]) => !commonStepFields.has(key) && !modeled?.has(key)));
  const step = { ...customFields, type: adapter ? get('adapterType').trim() : get('type') };
  if (adapter && (!step.type || ['api', 'browser'].includes(step.type))) throw new Error(`步骤 ${index + 1} 需要填写扩展适配器类型。`);
  if (!adapter) {
    step.path = get('path').trim();
    if (!step.path) throw new Error(`步骤 ${index + 1} 需要填写路径。`);
    if (get('contains')) step.contains = get('contains');
  }
  if (!adapter && step.type === 'browser') {
    if (get('selector').trim()) step.selector = get('selector').trim();
    if (get('actions').trim()) step.actions = parseJson(get('actions'), `步骤 ${index + 1} 的浏览器操作`);
    if (!step.selector && (step.actions === undefined || step.contains !== undefined)) {
      throw new Error(`步骤 ${index + 1} 需要填写 CSS 选择器，或在浏览器操作中使用 assertText 检查内容。`);
    }
  } else if (!adapter) {
    if (get('method').trim()) step.method = get('method').trim();
    for (const [field, label] of [['headers', '请求头'], ['body', '请求体']]) {
      if (get(field).trim()) step[field] = parseJson(get(field), `步骤 ${index + 1} 的${label}`);
    }
  }
  if (get('name').trim()) step.name = get('name').trim();
  for (const [field, label] of [['expectStatus', '预期状态码'], ['timeoutMs', '超时毫秒数']]) {
    if (adapter && field === 'expectStatus') continue;
    const value = get(field).trim();
    if (!value) continue;
    if (/^\d+$/.test(value)) step[field] = Number(value);
    else if (/^\{\{\s*[\w.-]+\s*\}\}$/.test(value)) step[field] = value;
    else throw new Error(`步骤 ${index + 1} 的${label}需要填写整数或数据引用。`);
  }
  return step;
}

function resolveParameter(value, data) {
  if (typeof value !== 'string') return value;
  const reference = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(value);
  if (reference) return Object.hasOwn(data, reference[1]) ? data[reference[1]] : undefined;
  return value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (original, key) =>
    Object.hasOwn(data, key) && ['string', 'boolean', 'number'].includes(typeof data[key]) ? String(data[key]) : original);
}

function mayWrite(spec) {
  return spec.steps.some((step) => resolveParameter(step.write, spec.data) === true ||
    (resolveParameter(step.type, spec.data) === 'api' &&
    writeMethods.has(String(resolveParameter(step.method, spec.data)).toUpperCase())));
}

function lockEditor(lock) {
  editorBusy = lock;
  const form = byId('case-form');
  if (lock) {
    lockedControls = Array.from(form.querySelectorAll('.fields button, .fields input, .fields textarea, .fields select, .editor-actions button'))
      .filter((control) => !control.disabled);
  }
  lockedControls.forEach((control) => { control.disabled = lock; });
  if (!lock) lockedControls = [];
  byId('new-case').disabled = lock;
  if (loaded) renderLibrary();
}

async function saveCase(spec, revision) {
  let result;
  try {
    result = await request('case', { body: { ...spec, _revision: revision } });
  } catch (error) {
    if (error.status === 409) throw new Error('用例版本冲突。草稿已保留，请刷新并重新载入库中的用例后再保存。');
    throw error;
  }
  const saved = result?.case ?? spec;
  selectedCase = spec.name;
  selectedRevision = Number.isInteger(saved._revision) ? saved._revision : undefined;
  state.cases = state.cases.some((item) => item.name === saved.name) ?
    state.cases.map((item) => item.name === saved.name ? saved : item) : [...state.cases, saved];
  dirty = false;
  renderLibrary();
  notify(`已保存「${spec.name}」。`);
  return saved;
}

function showSubmission(name, result, sourceNavigation) {
  const id = result?.id ?? result?.run?.id;
  notify(`已提交「${name}」执行。`);
  if (id != null && navigation === sourceNavigation && page === 'cases') {
    window.location.hash = `evidence/${encodeURIComponent(id)}`;
  }
}

function renderPlan() {
  byId('plan-panel').hidden = !pendingPlan;
  if (!pendingPlan) return;
  byId('plan-case').textContent = pendingPlan.name;
  byId('plan-revision').textContent = pendingPlan.revision;
  byId('plan-target').textContent = pendingPlan.targetOrigin;
  byId('plan-approve').disabled = decidingPlan;
  byId('plan-reject').disabled = decidingPlan;
}

async function decidePlan(decision) {
  if (!pendingPlan || decidingPlan) return;
  const plan = pendingPlan;
  const sourceNavigation = navigation;
  decidingPlan = true;
  renderPlan();
  try {
    await mutate(async () => {
      const approval = await request('approve', { body: { id: plan.id, by: 'local-user', decision } });
      if (decision === 'reject') {
        notify(`已拒绝「${plan.name}」的执行计划。`);
      } else {
        if (approval?.id !== plan.id || approval.status !== 'approved') throw new Error('服务未确认计划已获批准。');
        const run = await request('execute', { body: { id: plan.id } });
        showSubmission(plan.name, run, sourceNavigation);
      }
    });
  } catch (error) {
    notify(`计划操作未完成。${error.message}`, true);
  } finally {
    pendingPlan = null;
    decidingPlan = false;
    renderPlan();
    lockEditor(false);
  }
}

async function submitCase(event) {
  event.preventDefault();
  if (editorBusy) return;
  const run = event.submitter?.name === 'run';
  const errorNode = byId('case-error');
  message(errorNode, '');
  try {
    const nameInput = byId('case-name').value;
    const name = nameInput === originalCase.name ? nameInput : nameInput.trim();
    if (!name.trim()) throw new Error('请填写用例名称。');
    const data = parseObject(byId('case-data').value, '测试数据');
    const spec = { ...originalCase, name, steps: Array.from(byId('case-steps').children, readStep), data };
    const planNeeded = run && mayWrite(spec);
    if (planNeeded && !state.config.allowWrites) throw new Error('当前环境已禁用写入，请检查测试步骤和配置。');
    let revision = name === selectedCase ? selectedRevision : undefined;
    if (!run || planNeeded) {
      const overwrite = name !== selectedCase && state.cases.find((item) => item.name === name);
      if (overwrite) {
        if (!window.confirm(`「${name}」已存在。要用当前编辑内容覆盖该用例吗？`)) return;
        revision = overwrite._revision;
      }
    }
    const sourceNavigation = navigation;
    lockEditor(true);
    byId('case-form').setAttribute('aria-busy', 'true');
    try {
      await mutate(async () => {
        if (!run) return saveCase(spec, revision);
        if (!planNeeded) {
          const result = await request('run', { body: spec });
          showSubmission(name, result, sourceNavigation);
          return;
        }
        const saved = await saveCase(spec, revision);
        if (!Number.isInteger(saved._revision)) throw new Error('服务未返回已保存的用例版本。');
        const plan = await request('plan', { body: { name: saved.name, _revision: saved._revision } });
        if (!plan?.id || plan.name !== saved.name || plan.revision !== saved._revision || !plan.targetOrigin) {
          throw new Error('执行计划缺少已保存的用例版本或被测目标。');
        }
        pendingPlan = plan;
        renderPlan();
        if (navigation === sourceNavigation) byId('plan-reject').focus();
      });
    } finally {
      byId('case-form').removeAttribute('aria-busy');
      if (!pendingPlan) lockEditor(false);
    }
  } catch (error) {
    message(errorNode, error.message);
  }
}

function integrationContext() {
  const kind = byId('integration-kind').value;
  const wiki = kind === 'wiki-cache';
  const action = wiki ? byId('wiki-action').value : '';
  const tool = wiki ? wikiActions.get(action) : tools[kind];
  const key = wiki ? `${kind}/${action}` : kind;
  if (!integrationDrafts.has(key)) integrationDrafts.set(key, { input: '', pending: null, value: undefined, error: '' });
  const configured = wiki && action !== 'sync' ? loaded : state.config.integrations?.[wiki ? 'wiki' : kind]?.configured === true;
  return { kind, wiki, action, tool, configured, draft: integrationDrafts.get(key) };
}

function renderIntegration() {
  const { kind, wiki, tool, configured, draft } = integrationContext();
  const input = byId('integration-input');
  byId('wiki-action-field').hidden = !wiki;
  byId('integration-input-field').hidden = !tool.label;
  input.required = Boolean(tool.label);
  input.disabled = !tool.label;
  if (input.value !== draft.input) input.value = draft.input;
  input.placeholder = tool.example || '';
  byId('integration-label').textContent = tool.label || '';
  byId('integration-form').setAttribute('aria-busy', String(Boolean(draft.pending)));
  byId('integrate').textContent = draft.pending ? '请求处理中…' : tool.action;
  byId('integrate').disabled = Boolean(draft.pending) || !configured;
  message(byId('integration-config'), configured ? '' : loaded ? `${tool.name || 'Wiki'} 尚未配置。请在服务端配置后刷新状态。` : '正在读取集成配置…');
  message(byId('integration-error'), draft.error);
  byId('integration-result').hidden = draft.value === undefined;
  byId('integration-result-title').textContent = kind === 'ai' ? '生成的用例' : '读取结果';
  const output = draft.value === undefined ? '' : (wiki || kind === 'ai' ? JSON.stringify(draft.value, null, 2) : draft.value.text);
  if (byId('integration-output').textContent !== output) byId('integration-output').textContent = output;
  candidate = kind === 'ai' ? draft.value : null;
  byId('use-candidate').hidden = !candidate;
}

async function integrate(event) {
  event.preventDefault();
  const { kind, wiki, action, tool, configured, draft } = integrationContext();
  if (draft.pending || !configured) return;
  const input = draft.input.trim();
  if (tool.label && !input) {
    draft.error = `请填写${tool.label}。`;
    renderIntegration();
    return;
  }
  const pending = { obsolete: false };
  draft.pending = pending;
  draft.value = undefined;
  draft.error = '';
  renderIntegration();
  try {
    const result = await request(wiki ? 'wiki' : 'integrate', { body: wiki ? { action, input } : { kind, input } });
    const value = kind === 'ai' ? result?.case ?? result : result;
    if (!wiki && (kind === 'ai' ? !(value?.name && Array.isArray(value.steps)) : typeof value?.text !== 'string')) {
      throw new Error('集成返回的结果缺少必要字段。');
    }
    if (!pending.obsolete) draft.value = value;
  } catch (error) {
    if (!pending.obsolete) draft.error = error.message;
  } finally {
    if (draft.pending === pending) draft.pending = null;
    renderIntegration();
  }
}

byId('refresh').addEventListener('click', () => refresh(true));
byId('run-filter').addEventListener('change', renderAllRuns);
byId('evidence-run').addEventListener('change', (event) => {
  window.location.hash = `evidence/${encodeURIComponent(event.target.value)}`;
});
byId('new-case').addEventListener('click', () => {
  if (confirmReplacement()) {
    setCase();
    byId('case-name').focus();
  }
});
byId('case-form').addEventListener('input', markDirty);
byId('case-form').addEventListener('submit', submitCase);
byId('plan-approve').addEventListener('click', () => decidePlan('approve'));
byId('plan-reject').addEventListener('click', () => decidePlan('reject'));
byId('add-step').addEventListener('click', () => {
  appendStep().focus();
  markDirty();
});
byId('integration-form').addEventListener('submit', integrate);
byId('integration-kind').addEventListener('change', renderIntegration);
byId('wiki-action').addEventListener('change', renderIntegration);
byId('integration-input').addEventListener('input', (event) => {
  const { draft, action } = integrationContext();
  const previousInput = draft.input.trim();
  draft.input = event.target.value;
  if (draft.input.trim() !== previousInput) {
    draft.value = undefined;
    draft.error = '';
    if (draft.pending) {
      draft.pending.obsolete = true;
      if (action !== 'sync') draft.pending = null;
    }
  }
  renderIntegration();
});
byId('use-candidate').addEventListener('click', () => {
  if (!candidate || !confirmReplacement()) return;
  setCase(candidate, null, true);
  window.location.hash = 'cases';
});
window.addEventListener('hashchange', parseRoute);
window.addEventListener('beforeunload', (event) => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});

setCase();
parseRoute();
renderIntegration();
refresh();
window.setInterval(refresh, 3000);
