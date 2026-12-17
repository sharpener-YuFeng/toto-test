/**
 * 嵌套 scope 鏈解析（expand 展開列 / collection-composite 宮格 統一）。
 * 設計：skills/docs/nested-scope-填寫支持改造計劃.md §3。
 *
 * 原語分工：resolveScope 只做「定位」，返回最後一級 scope Locator；
 * 填寫一律由既有 fillTable / fillForm / fillCollectionItem 承接（填寫語義零改動）。
 */
import { Locator } from '@playwright/test';
import {
  getCollectionComposite,
  getCollectionItems,
  getRowChecked,
  getColumnIdToColIdMapCached,
  formItemIdOf,
  COLLECTION_ITEM_FORM_SELECTOR,
} from '../locator';
import { validateLocator } from '../locator-diagnostics';
import { waitForLocatorState } from '../wait-helpers';
import { ensureRowExpanded } from './expand';

/** 容器/項/展開區掛載確認等待預設（ms），與 collection.ts COMPOSITE_MOUNT_CONFIRM_MS 對齊 */
const DEFAULT_SCOPE_TIMEOUT_MS = 10_000;

/** 鏈步（生成端固化在 PO 方法內；ref 全部來自 models） */
export type ScopeChainStep =
  | { kind: 'composite'; compositeRef: string }
  | { kind: 'expand'; ownerTableRef: string };

/** 調用方逐層定位入參（順序＝鏈序；與 chain 逐一對齊） */
export interface ScopeStepInput {
  /** composite 步：成員項欄位交集（fieldId＝模型欄位 id；含 radio 欄位時改用 itemIndex——本路徑無 radio 選中項特判） */
  anchors?: Array<{ fieldId: string; text: string }>;
  /** composite 步：項索引（0 起；與 anchors 二選一，都缺省＝第一項） */
  itemIndex?: number;
  /** expand 步：外層表行 anchors（必填——禁止在未過濾列表憑索引定位行；colId＝外層表模型 columnId） */
  rowAnchors?: Array<{ colId: string; text: string }>;
}

export interface ResolveScopeOptions {
  /** L2 DOM 頁面根（或上層已解析 scope——供嵌套組合） */
  domPage: Locator;
  /** 鏈（生成端固化） */
  chain: ScopeChainStep[];
  /** 逐層入參（與 chain 等長） */
  scope: ScopeStepInput[];
  /** 容器/項/展開區掛載等待上限（ms，預設 10000） */
  timeoutMs?: number;
}

function describeChain(chain: ScopeChainStep[]): string {
  return chain
    .map((s, i) => `[${i}]${s.kind}:${s.kind === 'composite' ? s.compositeRef : s.ownerTableRef}`)
    .join(' → ');
}

/** 純校驗：鏈與入參步數一致、各步形態合法；錯誤信息回顯鏈元數據。 */
export function validateScopeChain(chain: ScopeChainStep[], scope: ScopeStepInput[]): void {
  if (chain.length !== scope.length) {
    throw new Error(
      `[resolveScope] scope 步數(${scope.length})與鏈長(${chain.length})不一致。chain=${describeChain(chain)}`,
    );
  }
  chain.forEach((step, i) => {
    const s = scope[i] ?? {};
    if (step.kind === 'expand') {
      if (!s.rowAnchors || s.rowAnchors.length === 0) {
        throw new Error(
          `[resolveScope] 第 ${i} 步 expand（外層表 ${step.ownerTableRef}）缺 rowAnchors——禁止憑索引定位行。chain=${describeChain(chain)}`,
        );
      }
    } else if (s.rowAnchors) {
      throw new Error(
        `[resolveScope] 第 ${i} 步 composite 不接受 rowAnchors（應為 anchors/itemIndex）。chain=${describeChain(chain)}`,
      );
    }
  });
}

/** expand 步：外層表內行定位（anchors）→ 冪等點展開 → 返回展開內容行。 */
async function resolveExpandStep(options: {
  current: Locator;
  step: { kind: 'expand'; ownerTableRef: string };
  input: ScopeStepInput;
  timeoutMs: number;
}): Promise<Locator> {
  const { current, step, input, timeoutMs } = options;
  const tablePanel = current.locator(`[id="${step.ownerTableRef}"]`);
  const mounted = await waitForLocatorState({ locator: tablePanel, state: 'visible', timeoutMs });
  if (!mounted) {
    await validateLocator({ locator: tablePanel, level: 'L3:Panel', selector: `[id="${step.ownerTableRef}"]`, parentLocator: current });
    throw new Error(`[resolveScope] 外層表 [id="${step.ownerTableRef}"] 未掛載（等待 ${timeoutMs}ms）`);
  }
  // fixed 列克隆防歧義：行搜索收斂到主體 wrapper（克隆 tbody 無展開觸發器/展開行）
  const mainWrapper = tablePanel.locator('.vxe-table--main-wrapper');
  const rowScope = (await mainWrapper.count()) > 0 ? mainWrapper : tablePanel;
  const colIdMap = await getColumnIdToColIdMapCached(tablePanel);
  const row = await getRowChecked({ panel: rowScope, anchors: input.rowAnchors ?? [], colIdMap, parentLocator: rowScope });
  return ensureRowExpanded({ row, timeoutMs });
}

/** composite 步：容器掛載確認 → 項解析（anchors fieldId 交集 / itemIndex / 第一項）→ 返回項 Locator。 */
async function resolveCompositeStep(options: {
  current: Locator;
  step: { kind: 'composite'; compositeRef: string };
  input: ScopeStepInput;
  timeoutMs: number;
}): Promise<Locator> {
  const { current, step, input, timeoutMs } = options;
  const composite = getCollectionComposite({ parentLocator: current, compositeRef: step.compositeRef });
  const mounted = await waitForLocatorState({ locator: composite, state: 'visible', timeoutMs });
  if (!mounted) {
    await validateLocator({ locator: composite, level: 'L3:CollectionComposite', selector: `[id="${step.compositeRef}"]`, parentLocator: current });
    throw new Error(`[resolveScope] 宮格容器 [id="${step.compositeRef}"] 未掛載（等待 ${timeoutMs}ms）`);
  }
  await validateLocator({ locator: composite, level: 'L3:CollectionComposite', selector: `[id="${step.compositeRef}"]`, parentLocator: current });
  const items = getCollectionItems({ composite });

  let index: number;
  if (input.anchors && input.anchors.length > 0) {
    const count = await items.count();
    const matched: number[] = [];
    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      let ok = true;
      for (const a of input.anchors) {
        const fid = formItemIdOf(a.fieldId);
        const esc = String(a.text).replace(/"/g, '\\"');
        const sel = [
          `.el-form-item[id="${fid}"]:has-text("${esc}")`,
          `.el-form-item[id="${fid}"]:has(input[value*="${esc}"])`,
          `.el-form-item[id="${fid}"]:has([title*="${esc}"])`,
        ].join(', ');
        if ((await item.locator(sel).first().count()) === 0) { ok = false; break; }
      }
      if (ok) matched.push(i);
    }
    if (matched.length === 0) {
      throw new Error(`[resolveScope] 宮格 [id="${step.compositeRef}"] anchors 0 命中（項數=${await items.count()}）`);
    }
    if (matched.length > 1) {
      throw new Error(`[resolveScope] 宮格 [id="${step.compositeRef}"] anchors 交集命中 ${matched.length} 項，請補充條件唯一定位`);
    }
    index = matched[0];
  } else {
    index = input.itemIndex ?? 0;
  }

  const item = items.nth(index);
  await waitForLocatorState({ locator: item, state: 'attached', timeoutMs });
  if ((await item.count()) === 0) {
    await validateLocator({ locator: item, level: 'L4:CollectionItem', selector: COLLECTION_ITEM_FORM_SELECTOR, parentLocator: composite });
    throw new Error(`[resolveScope] 宮格 [id="${step.compositeRef}"] 項不存在：索引 ${index}（當前項數 ${await items.count()}）`);
  }
  await validateLocator({ locator: item, level: 'L4:CollectionItem', selector: COLLECTION_ITEM_FORM_SELECTOR, parentLocator: composite });
  return item;
}

/**
 * 嵌套 scope 鏈解析：逐級收斂 composite（容器→項）與 expand（行→展開區），
 * 返回最後一級 scope Locator（composite 步＝項；expand 步＝展開內容行）。
 * 填寫承接：getPanelChecked({ domPage: <返回值>, panelRef }) / fillCollectionItem({ domPage: <返回值> })。
 */
export async function resolveScope(options: ResolveScopeOptions): Promise<Locator> {
  const { domPage, chain, scope, timeoutMs = DEFAULT_SCOPE_TIMEOUT_MS } = options;
  validateScopeChain(chain, scope);
  let current: Locator = domPage;
  for (let i = 0; i < chain.length; i++) {
    const step = chain[i];
    const input = scope[i] ?? {};
    current = step.kind === 'expand'
      ? await resolveExpandStep({ current, step, input, timeoutMs })
      : await resolveCompositeStep({ current, step, input, timeoutMs });
  }
  return current;
}
