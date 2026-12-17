/** Safe tree selection for Toto and Element UI trees. */
import { Locator, Page } from '@playwright/test';
import { dumpDomSnapshot } from '../locator-diagnostics';
import { pollUntil, remainingTime } from '../../../shared/runtime';

export interface FillTreeOptions {
  locator: Locator;
  value: string;
  label?: string;
  timeoutMs?: number;
}

interface NodeCandidate {
  index: number;
  text: string;
  depth: number;
  tier: 'exact' | 'prefix' | 'none';
  isLeaf: boolean | undefined;
  nodeKey: string;
  stableKey?: { attribute: string; value: string; selector: string };
}

interface ScanResult {
  candidates: NodeCandidate[];
  best?: NodeCandidate;
  leafAlts: string[];
  ambiguous: NodeCandidate[];
}

interface CurrentValue {
  hidden: string[];
  inputs: string[];
  displays: string[];
}

interface PopupBaseline { controlId?: string; visibleCount: number }

const POPOVER_ROOT = '.toto-tree-popover';
const NODE_SELECTOR = '.el-tree-node__content, .toto-tree-node';

function normalize(value: string): string { return value.trim().replace(/\s+/g, ' '); }
function escapeAttributeValue(value: string): string { return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

async function currentValue(target: Locator): Promise<CurrentValue> {
  return target.evaluate((el) => {
    const inputs = [el, ...Array.from(el.querySelectorAll('input,textarea,select'))]
      .filter((item) => /^(INPUT|TEXTAREA|SELECT)$/.test(item.tagName)) as HTMLInputElement[];
    const hidden: string[] = [];
    const visible: string[] = [];
    for (const input of inputs) {
      const value = (input.value ?? '').trim();
      if (input.type === 'hidden' || input.getAttribute('aria-hidden') === 'true') hidden.push(value);
      else if (value) visible.push(value);
    }
    const displays = Array.from(el.querySelectorAll('.el-select__tags-text, .el-tree__selected-label, [data-selected-label]'))
      .map((item) => (item.textContent || '').trim().replace(/\s+/g, ' ')).filter(Boolean);
    return { hidden, inputs: visible, displays };
  }).catch(() => ({ hidden: [], inputs: [], displays: [] }));
}

function authoritativeValues(state: CurrentValue): string[] {
  if (state.hidden.length) return state.hidden;
  const inputs = state.inputs.map(normalize).filter(Boolean);
  return inputs.length ? inputs : state.displays.map(normalize).filter(Boolean);
}

function expectedValueWritten(after: CurrentValue, before: CurrentValue, expectedValues: string[]): boolean {
  const expected = new Set(expectedValues.map(normalize).filter(Boolean));
  const current = authoritativeValues(after);
  const previous = authoritativeValues(before);
  if (!current.length || !current.some((value) => expected.has(value))) return false;
  if (current.some((value) => !expected.has(value))) return false;
  return JSON.stringify(current) !== JSON.stringify(previous);
}

async function popupBaseline(locator: Locator, page: Page): Promise<PopupBaseline> {
  const controlIds = await locator.evaluate((el) => {
    const nodes = [el, ...Array.from(el.querySelectorAll('[aria-controls], [aria-owns]'))];
    return nodes.flatMap((node) => [node.getAttribute('aria-controls'), node.getAttribute('aria-owns')])
      .filter((value): value is string => Boolean(value?.trim())).flatMap((value) => value.trim().split(/\s+/));
  }).catch(() => [] as string[]);
  const ids = [...new Set(controlIds)];
  if (ids.length > 1) throw new Error('[fillTree] 觸發控件關聯了多個彈層 id，無法確定樹彈層');
  const visibleCount = await page.locator(`${POPOVER_ROOT}:visible`).count().catch(() => 0);
  if (!ids.length && visibleCount > 0) {
    throw new Error(`[fillTree] 點擊前已有 ${visibleCount} 個未關聯可見樹彈層，不能把舊彈層當作本次控件`);
  }
  return { controlId: ids[0], visibleCount };
}

/** Batch-scan only visible nodes inside the popup proven to belong to this control. */
async function scanNodes(contents: Locator, target: string): Promise<ScanResult | null> {
  return contents.evaluateAll((elements, rawTarget) => {
    const stripNodeCode = (text: string): string => text.replace(/^\s*\d+\s*-\s*/, '').trim();
    const normalizeText = (text: string): string => text.trim().replace(/\s+/g, ' ');
    const query = String(rawTarget).trim();
    const all = elements as HTMLElement[];
    const candidates = all.map((element, index): NodeCandidate | null => {
      let current: HTMLElement | null = element;
      while (current) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return null;
        current = current.parentElement;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2 || element.getClientRects().length === 0) return null;
      const inner = element.querySelector('.toto-tree-node');
      const source = (inner ?? element) as HTMLElement;
      const text = normalizeText(source.innerText || source.textContent || '');
      if (!text) return null;
      let depth = 0;
      let parent: Element | null = element;
      while (parent) {
        if (parent.classList?.contains('el-tree-node')) depth += 1;
        parent = parent.parentElement;
      }
      const content = (element.classList?.contains('el-tree-node__content')
        ? element
        : element.closest('.el-tree-node__content')) as HTMLElement | null;
      const icon = content?.querySelector('.el-tree-node__expand-icon') as HTMLElement | null;
      let isLeaf: boolean | undefined;
      const dataLeaf = source.getAttribute('data-leaf') ?? content?.getAttribute('data-leaf');
      if (dataLeaf === 'true') isLeaf = true;
      else if (dataLeaf === 'false') isLeaf = false;
      else if (icon) isLeaf = icon.classList.contains('is-leaf');
      else if (source.hasAttribute('aria-expanded') || content?.hasAttribute('aria-expanded')) isLeaf = false;
      let tier: NodeCandidate['tier'] = 'none';
      if (query) {
        if (text === query) tier = 'exact';
        else if (text.startsWith(query) || stripNodeCode(text).startsWith(query)) tier = 'prefix';
      }
      const node = element.closest('.el-tree-node') ?? element;
      const nodeKey = node instanceof HTMLElement && node.id ? `id:${node.id}` : `node:${all.indexOf(content ?? element)}`;
      let stableKey: NodeCandidate['stableKey'];
      for (const attribute of ['data-node-key', 'data-key', 'data-code', 'data-value']) {
        const key = source.getAttribute(attribute) ?? content?.getAttribute(attribute);
        if (key?.trim()) {
          stableKey = {
            attribute,
            value: key,
            selector: source.classList.contains('toto-tree-node') ? '.toto-tree-node' : '.el-tree-node__content',
          };
          break;
        }
      }
      return { index, text, depth, tier, isLeaf, nodeKey, stableKey };
    }).filter((candidate): candidate is NodeCandidate => candidate !== null);

    const seen = new Set<string>();
    const unique = candidates.filter((candidate) => {
      if (seen.has(candidate.nodeKey)) return false;
      seen.add(candidate.nodeKey);
      return true;
    });
    const stableKeys = new Map<string, number>();
    for (const candidate of unique) {
      if (candidate.stableKey) {
        const key = `${candidate.stableKey.attribute}\0${candidate.stableKey.value}`;
        stableKeys.set(key, (stableKeys.get(key) ?? 0) + 1);
      }
    }
    const hasUniqueOptionKey = (candidate: NodeCandidate): boolean => {
      if (!candidate.stableKey) return false;
      return stableKeys.get(`${candidate.stableKey.attribute}\0${candidate.stableKey.value}`) === 1;
    };
    const eligible = (candidate: NodeCandidate): boolean => candidate.isLeaf === true || (candidate.isLeaf === undefined && hasUniqueOptionKey(candidate));
    const tierRank = (tier: NodeCandidate['tier']): number => tier === 'exact' ? 0 : tier === 'prefix' ? 1 : 2;
    unique.sort((a, b) => {
      if (tierRank(a.tier) !== tierRank(b.tier)) return tierRank(a.tier) - tierRank(b.tier);
      const rank = (candidate: NodeCandidate): number => candidate.isLeaf === true ? 0 : candidate.isLeaf === undefined ? 1 : 2;
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.depth !== b.depth) return b.depth - a.depth;
      return a.text.length - b.text.length;
    });
    const tier = unique.find((candidate) => candidate.tier !== 'none')?.tier;
    const matched = tier ? unique.filter((candidate) => candidate.tier === tier) : [];
    const selectable = matched.filter(eligible);
    // An unresolved candidate at this tier might itself be another selectable business leaf;
    // do not let missing leaf evidence make a known leaf appear uniquely safe.
    const possibleLeaves = matched.filter((candidate) => candidate.isLeaf !== false);
    return {
      candidates: unique,
      best: unique[0],
      leafAlts: Array.from(new Set(selectable.map((candidate) => candidate.text))).slice(0, 8),
      ambiguous: possibleLeaves.length > 1 ? possibleLeaves : [],
    };
  }, target).catch(() => null);
}

async function visiblePopover(page: Page, baseline: PopupBaseline, deadline: number): Promise<Locator> {
  const all = page.locator(`${POPOVER_ROOT}:visible`);
  const result = await pollUntil({
    condition: async () => {
      const count = await all.count().catch(() => 0);
      if (baseline.controlId) {
        const associated = page.locator(`${POPOVER_ROOT}[id="${escapeAttributeValue(baseline.controlId)}"]:visible`);
        const associatedCount = await associated.count().catch(() => 0);
        if (associatedCount > 1) throw new Error(`[fillTree] 控件關聯 id 命中 ${associatedCount} 個可見彈層`);
        return associatedCount === 1 ? associated : undefined;
      }
      if (count > 1) throw new Error(`[fillTree] 本次打開 ${count} 個可見樹彈層，無法確定目標彈層`);
      if (count === 1 && baseline.visibleCount === 0) return all;
      return undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 100, description: '等待本次關聯樹彈層可見',
  });
  if (!result) throw new Error('[fillTree] 截止時間內沒有可證明屬於本控件的唯一可見樹彈層');
  return result;
}

async function stableNodeLocator(popover: Locator, candidate: NodeCandidate): Promise<Locator> {
  if (candidate.stableKey) {
    const { attribute, value, selector } = candidate.stableKey;
    const keyed = popover.locator(`${selector}[${attribute}="${escapeAttributeValue(value)}"]:visible`);
    if (await keyed.count() === 1) {
      const text = normalize(await keyed.textContent().catch(() => ''));
      if (text === candidate.text && await keyed.isVisible().catch(() => false)) return keyed;
    }
  }
  const textTarget = popover.getByText(candidate.text, { exact: true });
  const count = await textTarget.count();
  if (count !== 1) throw new Error(`[fillTree] 完整標籤「${candidate.text}」重新定位得到 ${count} 個節點，已拒絕按 DOM 順序點選`);
  if (!(await textTarget.isVisible().catch(() => false))) throw new Error(`[fillTree] 完整標籤「${candidate.text}」重新定位後不可見`);
  return textTarget;
}

function describeFailure(scan: ScanResult | null, matchText: string): string {
  if (!scan?.best || scan.best.tier === 'none') return `沒有節點符合「${matchText}」`;
  if (scan.ambiguous.length > 1) {
    return `目標「${matchText}」同時符合 ${scan.ambiguous.length} 個葉節點或父葉未知候選，已拒絕按深度、標籤長度或 DOM 順序猜選：\n` +
      scan.ambiguous.map((candidate) => `  - ${candidate.text}`).join('\n');
  }
  if (scan.best.isLeaf === false) return `最佳匹配「${scan.best.text}」是已確認的父節點，沒有唯一可選葉節點。`;
  if (scan.best.isLeaf === undefined && !scan.best.stableKey) {
    return `最佳匹配「${scan.best.text}」缺少父/葉證據和穩定唯一業務鍵，無法確認它是可選項。`;
  }
  return `沒有唯一且穩定的可選葉節點；候選：${scan.candidates.slice(0, 8).map((candidate) => candidate.text).join('、') || '無'}`;
}

/** Select one uniquely identifiable tree node and verify an exact, changed authoritative value. */
export async function fillTree(options: FillTreeOptions): Promise<void> {
  const { locator, value, label, timeoutMs = 8000 } = options;
  const matchText = label || value;
  if (!value.trim() || !matchText.trim()) throw new Error('[fillTree] value/label 不得為空');
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const page = locator.page();
  const before = await currentValue(locator);
  const baseline = await popupBaseline(locator, page);

  const isBaseTreeRoot = await locator.evaluate((element) => element.classList?.contains('toto-tree-container-box')).catch(() => false);
  if (isBaseTreeRoot) {
    const trigger = locator.locator('.el-input');
    const count = await trigger.count();
    if (count !== 1) throw new Error(`[fillTree] base-tree 觸發控件應唯一，實際 ${count} 個`);
    await trigger.click({ timeout: remainingTime(deadline) });
  } else {
    await locator.click({ timeout: remainingTime(deadline) });
  }

  const popover = await visiblePopover(page, baseline, deadline);
  const searchInput = popover.locator('.tree-option-bar input, input[type="text"]');
  const searchCount = await searchInput.count();
  if (searchCount > 1) throw new Error(`[fillTree] 樹彈層內有 ${searchCount} 個搜尋框，無法確定輸入目標`);
  if (searchCount === 1 && await searchInput.isVisible().catch(() => false)) {
    await searchInput.fill('', { timeout: remainingTime(deadline) });
    await searchInput.fill(value, { timeout: remainingTime(deadline) });
  }

  let latest: ScanResult | null = null;
  const scan = await pollUntil({
    condition: async () => {
      latest = await scanNodes(popover.locator(NODE_SELECTOR), matchText);
      if (!latest?.best || latest.best.tier === 'none' || latest.ambiguous.length > 0) return undefined;
      const selected = latest.best;
      if (selected.isLeaf === false) return undefined;
      if (selected.isLeaf === undefined && !selected.stableKey) return undefined;
      return latest;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 100, description: '等待樹節點唯一匹配',
  });
  if (!scan?.best) {
    await dumpDomSnapshot(locator, 'fillTree');
    throw new Error(`[fillTree] ${describeFailure(latest, matchText)}`);
  }

  const candidate = scan.best;
  const clickTarget = await stableNodeLocator(popover, candidate);
  await clickTarget.click({ timeout: remainingTime(deadline) });
  const verified = await pollUntil({
    condition: async () => {
      const after = await currentValue(locator);
      return expectedValueWritten(after, before, [candidate.text, value]) ? after : undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 50, description: '確認樹控件精確回寫預期值',
  });
  if (!verified) {
    await dumpDomSnapshot(locator, 'fillTree');
    const after = await currentValue(locator);
    throw new Error(`[fillTree] 已點選唯一葉節點「${candidate.text}」，但控件沒有變更為完整預期值（目前 authoritative=${JSON.stringify(authoritativeValues(after))}）`);
  }
}
