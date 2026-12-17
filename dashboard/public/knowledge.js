'use strict';

(() => {
  const modules = window.TotoModules ??= {};
  const jobNames = { running: '同步中', paused: '待继续', completed: '已完成', superseded: '已由新任务接替' };
  const issueNames = { NOT_CACHED: '目标页面未缓存', SHORT_LINK_UNRESOLVED: '短链未解析' };

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function field(label, input) {
    const wrapper = node('label');
    wrapper.append(node('span', label), input);
    return wrapper;
  }

  function textInput(placeholder, maxLength) {
    const input = node('input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.maxLength = maxLength;
    input.required = true;
    return input;
  }

  modules.knowledge = async (root, api) => {
    const banner = node('p', '正在读取 Wiki 状态…');
    banner.setAttribute('role', 'status');
    const error = node('p', '');
    error.setAttribute('role', 'alert');
    const grid = node('div', undefined, 'module-grid');
    root.append(node('h2', 'Wiki 文档'), banner, error, grid);

    function panel(title) {
      const card = node('section', undefined, 'module-card module-stack');
      card.append(node('h3', title));
      grid.append(card);
      return card;
    }

    async function run(button, execute) {
      error.textContent = '';
      if (button) button.disabled = true;
      try { await execute(); }
      catch (cause) { error.textContent = cause.message || '操作失败。'; }
      finally { if (button) button.disabled = false; }
    }

    function button(label, execute, emphasis = false) {
      const item = node('button', label, `button ${emphasis ? 'primary' : 'outline'}`);
      item.type = 'button';
      item.addEventListener('click', () => run(item, execute));
      return item;
    }

    function form(fields, label, execute) {
      const item = node('form', undefined, 'module-row');
      const submit = node('button', label, 'button primary');
      submit.type = 'submit';
      item.append(...fields, submit);
      item.addEventListener('submit', (event) => {
        event.preventDefault();
        void run(submit, execute);
      });
      return item;
    }

    const space = panel('空间同步');
    const key = textInput('例如 DOCS', 128);
    const mode = node('select');
    for (const [value, label] of [['incremental', '增量同步'], ['full', '全量同步']]) {
      const option = node('option', label);
      option.value = value;
      mode.append(option);
    }
    const attachmentMode = node('select');
    for (const [value, label] of [['catalog', '仅附件目录'], ['files', '附件目录和文件'], ['none', '仅页面正文']]) {
      const option = node('option', label);
      option.value = value;
      attachmentMode.append(option);
    }
    const spaces = node('ul');
    const jobs = node('ul');
    space.append(form([field('空间键', key), field('模式', mode), field('同步范围', attachmentMode)], '开始同步', async () => {
      await api('wiki.start', {
        space: key.value.trim(), mode: mode.value,
        includeAttachments: attachmentMode.value !== 'none', cacheAttachments: attachmentMode.value === 'files',
      });
      await refreshStatus();
    }), spaces, node('h4', '同步记录'), jobs, button('刷新同步状态', refreshStatus));

    const directory = panel('空间目录');
    const directoryTitle = node('p', '从空间同步区选择要浏览的空间。');
    const directoryList = node('ul');
    const paging = node('div', undefined, 'module-row');
    directory.append(directoryTitle, directoryList, paging);

    const searchPanel = panel('本地检索');
    const query = textInput('输入简体或繁体关键词', 240);
    const results = node('ul');
    searchPanel.append(form([field('关键词', query)], '搜索', async () => {
      const found = await api('wiki.search', { query: query.value });
      results.replaceChildren(...found.map((page) => pageItem(page)));
      if (!found.length) results.append(node('li', '未找到匹配的缓存页面。'));
    }), results);

    const reader = panel('页面与附件');
    const pageId = textInput('输入数字编号', 24);
    pageId.inputMode = 'numeric';
    pageId.pattern = '[0-9]+';
    const pageVersion = node('p');
    const text = node('pre', undefined, 'module-output');
    const pageLinks = node('div', undefined, 'module-row');
    const attachments = node('ul');
    const attachmentActions = node('div', undefined, 'module-row');
    reader.append(form([field('页面编号', pageId)], '读取本地页面', () => showPage(pageId.value)),
      button('同步单页', () => showPage(pageId.value, true)), pageVersion, text, pageLinks,
      node('h4', '附件'), attachmentActions, attachments);

    const tools = panel('索引与链接');
    const short = textInput('短链编号或站内 /x/ 链接', 2048);
    const toolResult = node('div', undefined, 'module-stack');
    tools.append(form([field('Wiki 短链', short)], '解析短链', async () => {
      const link = await api('wiki.resolveShortLink', { value: short.value, refresh: true });
      toolResult.replaceChildren(node('p', `目标页面 ${link.pageId}`), button('读取目标页面', () => showPage(link.pageId)));
    }), button('检查缓存链接', async () => {
      const { checked, issues } = await api('wiki.checkLinks');
      const list = node('ul');
      for (const issue of issues) {
        list.append(node('li', `页面 ${issue.pageId} → ${issue.targetId ?? issue.code} · ${issueNames[issue.reason] ?? issue.reason}`));
      }
      toolResult.replaceChildren(node('p', `已检查 ${checked} 条链接，发现 ${issues.length} 条待处理。`), list);
    }), button('重建本地索引', async () => {
      const { indexed } = await api('wiki.reindex');
      toolResult.replaceChildren(node('p', `已重建 ${indexed} 个页面的索引。`));
    }), toolResult);

    let statusGeneration = 0;
    let directoryGeneration = 0;
    let pageGeneration = 0;
    let statusTimer;

    function pageItem(page, suffix = '') {
      const item = node('li');
      item.append(button(page.title, () => showPage(page.id)),
        node('span', ` · ${page.id} · 版本 ${page.version}${suffix}`));
      return item;
    }

    async function refreshStatus() {
      clearTimeout(statusTimer);
      const generation = ++statusGeneration;
      const status = await api('wiki.status');
      if (!root.isConnected || generation !== statusGeneration) return;
      banner.textContent = status.configured ? 'Wiki 已配置，可同步空间和页面。' : 'Wiki 尚未配置。已缓存的页面可离线查看。';
      spaces.replaceChildren(...status.spaces.map(({ space: spaceKey, pages, lastSuccess }) => {
        const row = node('li');
        row.append(button(spaceKey, () => showDirectory(spaceKey)),
          node('span', lastSuccess ? ` · ${pages} 页 · 最近完成 ${formatTime(lastSuccess)}` : ' · 等待首次同步完成'));
        return row;
      }));
      jobs.replaceChildren(...status.jobs.map((job) => {
        const row = node('li');
        const progress = job.phase === 'inventory' ? `已列出 ${job.total} 页` : `已处理 ${job.processed}/${job.total} 页，拉取正文 ${job.fetched} 页`;
        const modeName = job.mode === 'full' ? '全量' : '增量';
        row.append(node('span', `${job.space} · ${modeName} · ${jobNames[job.status]} · ${progress} · ${formatTime(job.updatedAt)}`));
        if (job.attachmentsSkipped) row.append(node('p', `${job.attachmentsSkipped} 个附件超过 5 MiB，仅保留目录记录。`));
        if (job.error) row.append(node('p', `${job.failedPage ? `页面 ${job.failedPage} · ` : ''}${job.error}`));
        if (job.status === 'paused') row.append(button('继续同步', async () => {
          await api('wiki.resume', { id: job.id });
          await refreshStatus();
        }));
        return row;
      }));
      if (!status.jobs.length) jobs.append(node('li', '暂无同步记录。'));
      if (status.jobs.some((job) => job.status === 'running')) {
        statusTimer = setTimeout(() => {
          if (root.isConnected) void run(null, refreshStatus);
        }, 1000);
      }
    }

    function formatTime(value) {
      return new Date(value).toLocaleString('zh-CN');
    }

    async function showDirectory(spaceKey, offset = 0) {
      const generation = ++directoryGeneration;
      const result = await api('wiki.pages', { space: spaceKey, offset });
      if (generation !== directoryGeneration) return;
      directoryTitle.textContent = result.items.length
        ? `${spaceKey} · 第 ${offset + 1}–${offset + result.items.length} 条，共 ${result.total} 个页面`
        : `${spaceKey} · 暂无已同步的目录`;
      directoryList.replaceChildren(...result.items.map((page) => pageItem(page, page.parentId ? ` · 上级 ${page.parentId}` : '')));
      paging.replaceChildren();
      if (offset > 0) paging.append(button('上一页', () => showDirectory(spaceKey, Math.max(0, offset - 50))));
      if (offset + result.items.length < result.total && result.items.length) {
        paging.append(button('下一页', () => showDirectory(spaceKey, offset + result.items.length)));
      }
    }

    async function showPage(id, sync = false) {
      const generation = ++pageGeneration;
      pageVersion.textContent = `正在读取页面 ${id}…`;
      text.replaceChildren();
      pageLinks.replaceChildren();
      attachmentActions.replaceChildren();
      attachments.replaceChildren();
      try {
        const page = await api(sync ? 'wiki.sync' : 'wiki.read', { pageId: id });
        if (generation !== pageGeneration) return;
        pageId.value = page.id;
        pageVersion.textContent = `${page.title} · 版本 ${page.version} · ${formatTime(page.syncedAt)}`;
        text.textContent = page.text;
        for (const id of page.links) pageLinks.append(button(`页面 ${id}`, () => showPage(id)));
        for (const link of page.shortLinks) {
          pageLinks.append(button(link.pageId ? `短链目标 ${link.pageId}` : `解析短链 ${link.code}`, async () => {
            const target = link.pageId ?? (await api('wiki.resolveShortLink', { value: link.code })).pageId;
            await showPage(target);
          }));
        }
        attachmentActions.append(button('同步附件目录', () => refreshAttachments(page.id, generation, true)));
        await refreshAttachments(page.id, generation);
      } catch (cause) {
        if (generation === pageGeneration) {
          if (pageVersion.textContent.startsWith('正在读取页面')) pageVersion.textContent = `页面 ${id} 读取失败。`;
          throw cause;
        }
      }
    }

    async function refreshAttachments(id, generation, sync = false) {
      const items = await api(sync ? 'wiki.syncAttachments' : 'wiki.attachments', { pageId: id });
      if (generation !== pageGeneration) return;
      attachments.replaceChildren(...items.map((item) => {
        const row = node('li', undefined, 'module-row');
        const size = item.bytes ?? item.cachedBytes;
        row.append(node('span', `${item.name} · 版本 ${item.version}${size === null ? '' : ` · ${size} 字节`}`));
        row.append(button(item.cached ? '下载本地副本' : '下载并缓存', async () => {
          const file = await api('wiki.downloadAttachment', { pageId: id, id: item.id });
          const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
          const anchor = node('a');
          anchor.href = url;
          anchor.download = file.name;
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          await refreshAttachments(id, generation);
        }));
        if (item.cached) row.append(button('清除缓存', async () => {
          await api('wiki.removeAttachment', { pageId: id, id: item.id });
          await refreshAttachments(id, generation);
        }));
        return row;
      }));
      if (!items.length) attachments.append(node('li', '没有本地附件目录记录。'));
    }

    await run(null, refreshStatus);
  };
})();
