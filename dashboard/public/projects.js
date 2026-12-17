'use strict';
(() => {
  function el(tag, text, cls = '') {
    const node = document.createElement(tag);
    node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function btn(label, fn, primary = false) {
    const button = el('button', label, 'button ' + (primary ? 'primary' : 'outline'));
    button.type = 'button';
    button.onclick = fn;
    return button;
  }
  function row(...children) {
    const div = el('div', null, 'module-row');
    div.append(...children);
    return div;
  }
  function card(title) {
    const div = el('div', null, 'module-card module-stack');
    div.append(el('h2', title));
    return div;
  }
  function switchTo(id) {
    const url = new URL(location.href);
    url.search = '';
    if (id !== 'default') url.searchParams.set('group', id);
    url.hash = 'overview';
    location.assign(url.href);
  }
  window.TotoModules.projects = async (root, api) => {
    const [{ groups, canWrite, canSeal }, current] = await Promise.all([api('list'), api('config')]);
    root.append(
      el('h1', '项目组与环境'),
      el('p', '切换项目会重新加载工作台。后台任务继续在原项目运行，记录与缓存按项目隔离。', 'module-tip'),
    );
    const layout = el('div', null, 'module-grid');
    const library = card('本机项目');
    const edit = card('新建项目');
    layout.append(library, edit);
    root.append(layout);
    const form = el('form', null, 'module-stack');
    const fields = [
      ['project', '项目名称', '示例项目'],
      ['environment', '环境', 'local'],
      ['targetUrl', '被测地址', '留空使用本地示例'],
      ['aiEndpoint', 'AI 接口地址', 'https://…/v1/responses'],
      ['model', '模型名称', '按服务商填写'],
      ['jiraBase', 'Jira 根地址', 'https://…'],
      ['jiraVersion', 'Jira REST 版本', '3'],
      ['wikiBase', 'Wiki 根地址', 'https://…/wiki'],
      ['timeoutMs', '集成超时（毫秒）', '10000'],
    ];
    const inputs = {};
    for (const [key, label, placeholder] of fields) {
      const wrap = el('label', label, 'field');
      const control = el('input');
      control.name = key;
      control.required = ['project', 'environment'].includes(key);
      control.placeholder = placeholder;
      if (['timeoutMs', 'jiraVersion'].includes(key)) control.type = 'number';
      if (['aiEndpoint', 'jiraBase', 'wikiBase', 'targetUrl'].includes(key)) control.type = 'url';
      inputs[key] = control;
      wrap.append(control);
      form.append(wrap);
    }
    const writes = el('input');
    writes.type = 'checkbox';
    writes.disabled = !canWrite;
    const label = el('label', null, 'module-row');
    label.append(writes, el('span', canWrite ? '允许经审批的写入' : '服务端已禁用写入'));
    const submit = el('button', '创建并切换', 'button primary');
    submit.type = 'submit';
    const feedback = el('p', '', 'module-tip');
    feedback.setAttribute('role', 'status');
    form.append(
      label,
      el('p', '地址中请勿填写令牌或账号。凭据保存在项目专属目录，独立于默认项目。', 'module-tip'),
      submit,
      feedback,
    );
    edit.append(form);
    let editing = false;
    function populate(value) {
      editing = !!value;
      edit.querySelector('h2').textContent = editing ? '编辑当前项目' : '新建项目';
      for (const [key, input] of Object.entries(inputs)) input.value = value?.[key] ?? '';
      writes.checked = !!value?.allowWrites && canWrite;
      submit.textContent = editing ? '保存并重新加载' : '创建并切换';
      feedback.textContent = '';
    }
    library.append(btn('＋ 新建项目', () => populate(null)));
    for (const g of groups) {
      const active = g.id === api.groupId;
      const item = el('div', null, 'module-entry');
      item.append(el('strong', g.project + ' · ' + g.environment), el('small', g.id, 'module-tip'));
      if (active) {
        item.append(el('span', '当前项目', 'environment'));
        if (!current.readOnly) item.append(btn('编辑配置', () => populate(current)));
        else item.append(el('p', '默认项目由启动配置管理，可在这里新建独立项目。', 'module-tip'));
      } else item.append(btn('切换项目', () => switchTo(g.id)));
      library.append(item);
    }
    if (!current.readOnly) {
      populate(current);
      const vault = card('当前项目凭据');
      library.append(vault);
      vault.append(
        el(
          'p',
          '环境变量前缀 TOTO_GROUP_' + current.id.replaceAll('-', '_').toUpperCase() + '_',
          'module-tip',
        ),
      );
      if (canSeal) {
        const credentials = el('form', null, 'module-stack');
        for (const [key, name] of Object.entries({
          AI_API_KEY: 'AI 密钥',
          JIRA_USERNAME: 'Jira 用户名',
          JIRA_TOKEN: 'Jira 令牌',
          WIKI_USERNAME: 'Wiki 用户名',
          WIKI_TOKEN: 'Wiki 令牌',
        })) {
          const label = el('label', name, 'field');
          const field = el('input');
          field.type = 'password';
          field.name = 'TOTO_' + key;
          field.autocomplete = 'new-password';
          label.append(field);
          credentials.append(label);
        }
        const save = el('button', '加密并替换整组凭据', 'button outline');
        const status = el('p', '', 'module-tip');
        credentials.append(
          el('p', '只对左侧当前项目生效。请先保存服务地址。未填写的旧凭据将被移除。', 'module-tip'),
          save,
          status,
        );
        credentials.onsubmit = async (e) => {
          e.preventDefault();
          if (save.disabled || !confirm('确认替换当前项目全部 Windows 加密凭据？')) return;
          save.disabled = true;
          try {
            const values = Object.fromEntries([...new FormData(credentials)].filter(([, v]) => v));
            await api('credentials', { id: current.id, revision: current.revision, credentials: values });
            credentials.reset();
            if (root.isConnected) location.reload();
          } catch (error) {
            status.textContent = error.message;
          } finally {
            save.disabled = false;
          }
        };
        vault.append(credentials);
      }
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const data = { allowWrites: writes.checked };
      for (const [key, input] of Object.entries(inputs)) {
        if (input.type === 'number' && !input.value) continue;
        data[key] = input.type === 'number' ? Number(input.value) : input.value.trim();
      }
      if (editing) Object.assign(data, { id: current.id, revision: current.revision });
      if (!confirm('保存后将重新加载工作台，未保存的编辑可能丢失。确定继续？')) return;
      submit.disabled = true;
      try {
        const result = await api(editing ? 'update' : 'create', data);
        if (root.isConnected) switchTo(result.id);
      } catch (e) {
        feedback.textContent = e.message;
      } finally {
        submit.disabled = false;
      }
    };
  };
  window.TotoModules.logs = async (root, api) => {
    const query = el('input');
    query.placeholder = '搜索操作、时间或记录编号';
    query.setAttribute('aria-label', '搜索日志');
    const entries = card('操作记录');
    const result = el('div', null, 'module-stack');
    const older = btn('加载更早记录', () => load(false));
    older.hidden = true;
    let before,
      epoch = 0;
    async function load(reset) {
      const current = ++epoch;
      if (reset) {
        before = undefined;
        result.replaceChildren();
      }
      older.disabled = true;
      try {
        const items = await api('search', { query: query.value.trim(), before });
        if (current !== epoch || !root.isConnected) return;
        if (!items.length) result.append(el('p', '没有更多记录。', 'module-tip'));
        for (const item of items) {
          const tile = el('div', null, 'module-entry');
          tile.append(
            row(el('strong', item.action), el('small', item.at, 'module-tip')),
            el('code', item.detail),
          );
          result.append(tile);
        }
        before = items.at(-1)?.seq;
        older.hidden = items.length < 100;
      } catch (e) {
        if (epoch === current) result.append(el('p', e.message, 'problem'));
      } finally {
        if (epoch === current) older.disabled = false;
      }
    }
    const plans = card('计划与决策');
    const list = el('div', null, 'module-stack');
    async function timeline() {
      const items = await api.plans();
      list.replaceChildren();
      for (const plan of items) {
        const tile = el('div', null, 'module-entry');
        tile.append(
          el('strong', plan.name + ' · ' + plan.status),
          el('small', plan.createdAt + ' · ' + (plan.actor || '未决策'), 'module-tip'),
          el('code', plan.id),
        );
        if (plan.runId) {
          const link = el('a', '查看运行报告', 'text-link');
          link.href = '#evidence/' + encodeURIComponent(plan.runId);
          tile.append(link);
        }
        list.append(tile);
      }
      if (!items.length) list.append(el('p', '暂无计划', 'module-tip'));
    }
    query.oninput = () => {
      epoch++;
      older.hidden = true;
      result.replaceChildren();
    };
    query.onkeydown = (e) => {
      if (e.key === 'Enter') load(true);
    };
    entries.append(
      row(
        query,
        btn('查询', () => load(true), true),
      ),
      result,
      older,
    );
    plans.append(list);
    const grid = el('div', null, 'module-grid');
    grid.append(entries, plans);
    root.append(
      el('h1', '日志中心'),
      el('p', '按当前项目查看操作和计划。时间采用 UTC，日志不含用例正文和凭据。', 'module-tip'),
      grid,
    );
    await Promise.all([load(true), timeline()]);
  };
})();
