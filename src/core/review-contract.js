'use strict';

const { fail, safeText } = require('./review-provider');
const LEVELS = ['critical', 'major', 'minor'];
const CATEGORIES = ['conflict', 'missing', 'ambiguous', 'incorrect', 'other'];
const REPAIR = ['fixed', 'unresolved', 'insufficient'];
const FINDINGS = '输出 {findings:[{title,category,severity,sourceId,quote,reason,suggestion}],questions:[{question,reason}]}。category 仅 conflict/missing/ambiguous/incorrect/other，severity 仅 critical/major/minor。quote 必须是 sourceId 原文中的连续引用。仅列证据充分且可以采取行动的问题，证据不足写入 questions，可返回空数组。最多二十条问题和十条待核项。';
const CONTRACTS = Object.freeze({
  design: '根据给定需求设计测试，输出 {title,scenarios:[{name,sourceId,quote,expected}],gaps:[string]}。引用来源 id 及连续原文，可列出暂时无法验证的缺口。仅设计只读 API 查询，最多二十条场景。',
  draft: '依据来源和设计输出 {name,steps:[{type:"api",path,expectStatus,contains?}]}。每步必须是同目标相对路径的只读 GET。每个 expectStatus 都须为整数。来源未给出明确接口则不猜测，只输出 steps 为空数组，并由验证报告标记需补齐。不要生成凭据、外部 URL、写入请求或探测指令。',
  findings: FINDINGS,
  supplement: '针对原报告的待核问题分析新增资料，补充依据及仍待核实事项。原报告问题的编号从 1 开始。' +
    FINDINGS + '另外在同一对象输出 answers:[{questionNumber,sourceId,quote,conclusion}]，仅回答新增证据能够支持的问题。',
  recheck: '逐项对照原问题与修订资料，输出 {repairs:[{findingId,status,sourceId,quote,reason}]}。每条原问题恰好返回一次。status 仅 fixed/unresolved/insufficient。fixed 和 unresolved 必须给出修订资料中的连续原文及理由。缺证据时用 insufficient，省略 sourceId 和 quote。',
});

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('需要 JSON 对象。');
  return value;
}

function text(value, limit, settings, label) {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0') || !value.trim()) {
    fail(label + '需要 1 至 ' + limit + ' 个字符。');
  }
  const clean = safeText(value.trim(), settings, limit);
  if (clean !== value.trim() || /(?:\b(?:password|authorization|access[_-]?token|api[_-]?key|secret)\s*[:=]\s*['"]?[\w\/+.-]{4,}|\bBearer\s+\S+)/i.test(clean)) {
    fail(label + '含疑似凭据，请移除后再提交。');
  }
  return clean;
}

function list(value, limit, label) {
  if (!Array.isArray(value) || value.length > limit) fail(label + '需要列表，最多 ' + limit + ' 项。');
  return value;
}

function evidence(item, sources, settings) {
  const source = sources.find(entry => entry.id === item.sourceId);
  const quote = text(item.quote, 1000, settings, '证据原文');
  if (!source || !source.text.includes(quote)) fail('证据引文与所选来源的冻结原文不匹配。');
  return { sourceId: source.id, quote };
}

function applyContract(stage, value, context, settings) {
  object(value);
  const checkText = (input, limit, label) => text(input, limit, settings, label);
  if (stage === 'design') {
    const result = {
      title: checkText(value.title, 160, '测试标题'),
      scenarios: list(value.scenarios, 20, '测试场景').map(item => {
        object(item);
        return { ...evidence(item, context.sources, settings),
          name: checkText(item.name, 160, '场景名称'), expected: checkText(item.expected, 1000, '预期结果') };
      }),
      gaps: list(value.gaps ?? [], 20, '覆盖缺口').map(item => checkText(item, 1000, '覆盖缺口')),
    };
    if (!result.scenarios.length && !result.gaps.length) fail('请列出测试场景或覆盖缺口。');
    return result;
  }
  if (stage === 'draft') {
    const steps = list(value.steps, 50, 'API 步骤').map(item => {
      object(item);
      if (item.type !== 'api' || (item.method !== undefined && item.method !== 'GET') ||
          (item.write !== undefined && item.write !== false) || !Number.isInteger(item.expectStatus) ||
          item.expectStatus < 100 || item.expectStatus > 599) fail('测试草稿仅接受含有效状态码的只读 API 步骤。');
      const path = checkText(item.path, 2048, '接口路径');
      if (!/^\/(?!\/)[^\s\\#\p{Cc}]*$/u.test(path) || path.includes('{{')) fail('接口路径必须是同目标相对路径。');
      let decoded;
      try {
        decoded = decodeURIComponent(path.replace(/\+/g, ' '));
      } catch {
        fail('接口路径编码无效。');
      }
      checkText(decoded, 2048, '接口路径');
      const url = new URL(path, 'https://draft.invalid');
      if (url.origin !== 'https://draft.invalid' ||
          [...url.searchParams.keys()].some(key => /^(?:access[_-]?token|password|authorization|cookie|token|api[_-]?key|secret)$/i.test(key))) {
        fail('接口路径的参数包含凭据字段。');
      }
      const step = { type: 'api', path, expectStatus: item.expectStatus };
      if (item.contains !== undefined) step.contains = checkText(item.contains, 2000, '文本断言');
      return step;
    });
    return { name: checkText(value.name, 160, '用例名称'), steps };
  }
  if (stage === 'recheck') {
    const known = new Set(context.findings.map(item => item.id));
    const repairs = list(value.repairs, 20, '复查结果').map(item => {
      object(item);
      if (!known.delete(item.findingId) || !REPAIR.includes(item.status)) fail('复查必须使用有效问题编号及结论。');
      const result = { findingId: item.findingId, status: item.status, reason: checkText(item.reason, 1000, '复查依据') };
      if (item.status !== 'insufficient') Object.assign(result, evidence(item, context.sources, settings));
      return result;
    });
    if (known.size) fail('每条原问题都需要复查结论。');
    return { repairs };
  }
  const findings = list(value.findings, 20, '检查问题').map(item => {
    object(item);
    if (!LEVELS.includes(item.severity) || !CATEGORIES.includes(item.category)) fail('请选择有效的问题级别及分类。');
    return {
      ...evidence(item, context.sources, settings),
      title: checkText(item.title, 160, '问题标题'), category: item.category, severity: item.severity,
      reason: checkText(item.reason, 1200, '问题说明'), suggestion: checkText(item.suggestion, 1200, '修复建议'),
    };
  });
  const questions = list(value.questions ?? [], 10, '待核问题').map(item => {
    object(item);
    return { question: checkText(item.question, 300, '待核问题'), reason: checkText(item.reason, 1000, '所缺证据') };
  });
  if (stage !== 'supplement') return { findings, questions };
  const pending = new Map(context.baseline.questions.map((item, index) => [index + 1, item.question]));
  const answers = list(value.answers ?? [], 10, '补充结论').map(item => {
    object(item);
    const question = pending.get(item.questionNumber);
    if (!question) fail('补充结论需要使用原报告的有效问题序号，且每题只能回答一次。');
    pending.delete(item.questionNumber);
    return { question, questionNumber: item.questionNumber, ...evidence(item, context.sources, settings),
      conclusion: checkText(item.conclusion, 1200, '补充结论') };
  });
  return { findings, questions, answers };
}

module.exports = { applyContract, CONTRACTS, LEVELS, object, text, list };
