'use strict';

const { fail } = require('./review-provider');

const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ESCAPE[char]);
const LEVEL = { critical: '严重', major: '主要', minor: '次要' };
const REPAIR = { fixed: '已修复', unresolved: '尚未修复', insufficient: '证据不足' };

function documentHtml(report) {
  const findings = report.findings.map(item => `
    <article><h2>${escape(item.title)}</h2>
    <p>级别 ${LEVEL[item.severity]}　来源 ${escape(item.sourceTitle || item.sourceId)}</p>
    <blockquote>${escape(item.quote)}</blockquote>
    <p>${escape(item.reason)}</p><p>修复建议　${escape(item.suggestion)}</p>
    ${item.repair ? `<p>复查　${REPAIR[item.repair.status]}　${escape(item.repair.reason)}</p>
      <blockquote>${escape(item.repair.quote)}</blockquote>` : ''}</article>`).join('');
  const questions = report.questions.map(item => `<li>${escape(item.question)}　${escape(item.reason)}</li>`).join('');
  const answers = (report.answers ?? []).map(item => `<li><strong>${escape(item.question)}</strong>
    <p>${escape(item.conclusion)}</p><blockquote>${escape(item.quote)}</blockquote>
    <p>来源 ${escape(item.sourceId)}</p></li>`).join('');
  const sources = report.sources.map(item => `<li>${escape(item.title)}　${escape(item.version || '')}</li>`).join('');
  const attachments = (report.attachments || []).map(item =>
    `<li>${escape(item.name)}　${escape(item.mime)}　${escape(item.note || '已分析')}</li>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>${escape(report.title)}</title><style>
  body{font:12pt/1.5 system-ui,sans-serif;color:#14243a;margin:0}h1{font-size:23pt}
  h2{font-size:14pt;margin:0}article{padding:10pt 0;border-top:1px solid #ccc}
  p,blockquote{white-space:pre-wrap;overflow-wrap:anywhere}
  blockquote{margin:8pt 0;padding:6pt;background:#eef2f6}
  </style><main><h1>${escape(report.title)}</h1><p>工作流 ${escape(report.workflowId)}　${escape(report.completedAt)}</p>
  <h2>来源及版本</h2><ul>${sources}</ul>
  ${attachments ? `<h2>附件</h2><ul>${attachments}</ul>` : ''}
  <p>符合所选级别的问题 ${report.findings.length} 项</p>${findings}
  ${answers ? `<h2>补充结论</h2><ol>${answers}</ol>` : ''}
  ${questions ? `<h2>待核问题</h2><ul>${questions}</ul>` : ''}</main></html>`;
}

async function exportPdf(report, signal) {
  const { chromium } = require('playwright');
  let browser;
  const stop = () => { void browser?.close().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    browser = await chromium.launch({ timeout: 10000 });
    signal.throwIfAborted();
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.route('**/*', route => route.abort());
    await page.setContent(documentHtml(report), { timeout: 10000 });
    return await page.pdf({ format: 'A4', printBackground: true,
      margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' } });
  } catch {
    return fail(signal.aborted ? 'PDF 导出已中止。' : '无法生成 PDF，请检查本机 Playwright Chromium 安装。');
  } finally {
    signal.removeEventListener('abort', stop);
    await browser?.close().catch(() => {});
  }
}

module.exports = { exportPdf, documentHtml };
