/**
 * collection-composite（宮格）成員項填寫
 *
 * 一個項 = 一行，表現形式為表單面板而非表格行（對位 vxe-table 的 fillTable/fillTableRow）：
 *   - fillCollectionItem  對標 fillTableRow：單項填寫（anchors 交集 / itemIndex / 預設第一項定位）
 *   - fillCollectionItems 對標 fillTable：批次填寫（逐項 index；配合 clickAdd 逐項點新增，無編輯態）
 *
 * DOM 結構與定位順序（skills/docs/collection-composite-填寫支持改造計劃.md §3.2.1）：
 *   容器 [id=compositeRef]（動態掛載）→ 項 .el-form[id$="-Form"]（文檔序=資料序）
 *   → 成員面板 [id=memberPanelRef]（項 scope 內恰 1 個）→ L4/L5 表單項照舊（復用 fillForm）。
 *   ⚠️ N 個項 = N 個同 id 成員面板 → 必須先收斂到項、再找面板，順序不可反。
 */
import { Locator } from '@playwright/test';
import type { FormField, ComponentHandler } from '../types';
import { getCollectionComposite, getCollectionItems, getCollectionItemPanel, formItemIdOf, COLLECTION_ITEM_FORM_SELECTOR } from '../locator';
import { validateLocator } from '../locator-diagnostics';
import { waitForLocatorState } from '../wait-helpers';
import { fillForm, type FieldHooks } from './fill-form';

/** L3 容器掛載確認等待（ms）：collection-composite 常由後端取數動態掛載（10s 級）。
 *  與 L4/L5 的 3s 欄位級 waitFor 域分立常量，避免調參分叉（計劃 §3.2.5）。 */
const COMPOSITE_MOUNT_CONFIRM_MS = 10_000;
/** 新增項掛載等待（ms）：對標 fillTable 的新增行等待。 */
const NEW_ITEM_MOUNT_MS = 15_000;

/**
 * 項定位 anchor：對標 fillTableRow 的 { colId, text }，鍵改為成員面板欄位。
 * 匹配語義鏡像 getRow（contains；text === '' 為空值 anchor）。
 */
export interface CollectionItemAnchor {
  /** 模型欄位 id（FormField.id，如 f3hs2yJZ5uTb8；PO 的 PANEL_FIELD_IDS 提供）——與 label 二選一 */
  fieldRef?: string;
  /** 模型欄位中文標籤（FormField.label）——與 fieldRef 二選一，由 fields 元數據反查 */
  label?: string;
  /** 期望值：contains 匹配（radio 只認選中項；'' = 空值 anchor） */
  text: string;
}

/** 項級回調上下文：本次處理的項定位身分（對標 RowHookContext）。 */
export interface CollectionItemHookContext {
  /** 容器 Locator */
  composite: Locator;
  /** 該項 Locator（行級 el-form） */
  item: Locator;
  /** 項索引（0 起） */
  itemIndex: number;
  /** 成員面板 id */
  memberPanelRef: string;
}

/** 項級回調集合（對標 RowHooks）。 */
export interface CollectionItemHooks {
  /** 該項任一欄位填值前觸發 */
  onBeforeItem?: (ctx: CollectionItemHookContext) => Promise<void> | void;
  /** 該項全部欄位填值完成後觸發 */
  onAfterItem?: (ctx: CollectionItemHookContext) => Promise<void> | void;
}

export interface FillCollectionItemOptions {
  /** L2 DOM 頁面根 */
  domPage: Locator;
  /** 容器 id（模型 collection-composite 節點 id） */
  compositeRef: string;
  /** 成員面板 id（該次填寫的 form-panel 模型節點 id） */
  memberPanelRef: string;
  /** 該成員面板欄位元數據（PO 生成，照舊復用 FormField） */
  fields: FormField[];
  /** 資料集（ref/label/propertyPath → value），語義與 fillForm 完全一致 */
  values: Record<string, unknown>;
  /** 項索引（0 起）；與 anchors 二選一，都缺省 = 第一項 */
  itemIndex?: number;
  /** anchor 交集唯一定位既有項（命中 ≠1 即報錯 + 快照） */
  anchors?: CollectionItemAnchor[];
  /** 容器/項/面板掛載等待上限（ms，預設 10000） */
  timeoutMs?: number;
  customHandlers?: Record<string, ComponentHandler>;
  hooks?: FieldHooks;
  itemHooks?: CollectionItemHooks;
}

export interface FillCollectionItemsOptions
  extends Omit<FillCollectionItemOptions, 'values' | 'itemIndex' | 'anchors'> {
  /** 每項一份 values（鍵語義同 fillTable.rows） */
  rows: Array<Record<string, unknown>>;
  /**
   * 新增項動作回調（如 () => po.clickXxxAddBtn()，復用 PO click 方法的 Checked + 權限歸因紀律）。
   * 模型 composite 節點無 addButtonRef（按鈕在 composite 之外），core 不自行定位；
   * 缺省 = 不點新增，僅按 index 逐項填既有/已存在項。
   */
  clickAdd?: () => Promise<void> | void;
}

/** radio 家族組件：group 文字流含全部選項文字，anchor 的通用 :has-text 必誤匹配 → 只認選中項 */
const RADIO_FAMILY_TYPES = new Set(['radio', 'radio-button', 'wf-task-event', 'wf-task-handled']);

/**
 * anchor 的表單項匹配選擇器（鏡像 getRow 的 cell 匹配語義，域收斂到表單項）：
 * 文字 / input value / title（tree 選中回顯）任一 contains 命中即滿足；
 * radio 家族特判只認選中項（選項文字都在 formItem 文字流裡，純 :has-text 會誤匹配未選中項）；
 * text === '' 空值 anchor：無非空白文字、無非空 input value、無非空 title。
 */
function anchorSelectorOf(fieldRef: string, text: string, componentType?: string): string {
  const fid = formItemIdOf(fieldRef);
  if (text === '') {
    // text-matches 引數為 regexp body（CSS 字串內 \ 需雙重轉義：\\\\S → \S），同 getRow
    return `.el-form-item[id="${fid}"]:not(:text-matches("\\\\S"))` +
      `:not(:has(input[value]:not([value=""])))` +
      `:not(:has([title]:not([title=""])))`;
  }
  const esc = text.replace(/"/g, '\\"');
  if (componentType && RADIO_FAMILY_TYPES.has(componentType)) {
    return [
      `.el-form-item[id="${fid}"]:has(label.el-radio.is-checked:has-text("${esc}"))`,
      `.el-form-item[id="${fid}"]:has(label.el-radio-button.is-checked:has-text("${esc}"))`,
    ].join(', ');
  }
  return [
    `.el-form-item[id="${fid}"]:has-text("${esc}")`,
    `.el-form-item[id="${fid}"]:has(input[value*="${esc}"])`,
    `.el-form-item[id="${fid}"]:has([title*="${esc}"])`,
  ].join(', ');
}

/** anchor 條件描述（錯誤信息用） */
function describeAnchors(resolved: Array<{ fieldRef: string; text: string }>): string {
  return resolved.map((a) => `[id="${formItemIdOf(a.fieldRef)}"]~"${a.text}"`).join(' ∩ ');
}

/** anchor 欄位身分解讀：fieldRef 優先，label 由 fields 元數據反查（PO 的 fields 含 label）；
 *  componentType 由 fields 元數據帶出（radio 家族選中項特判用） */
function resolveAnchorFieldRefs(anchors: CollectionItemAnchor[], fields: FormField[]): Array<{ fieldRef: string; text: string; componentType?: string }> {
  return anchors.map((a) => {
    const field = a.fieldRef ? fields.find((f) => f.id === a.fieldRef) : fields.find((f) => f.label === a.label);
    const fieldRef = a.fieldRef ?? field?.id;
    if (!fieldRef) {
      throw new Error(`[fillCollectionItem] anchor 缺 fieldRef 且 label="${a.label}" 無法從 fields 元數據反查（fields: [${fields.map((f) => f.label).join(', ')}]）`);
    }
    return { fieldRef, text: a.text ?? '', componentType: field?.componentType };
  });
}

/**
 * 等待容器掛載 + L3 Checked 驗證（fillCollectionItem / fillCollectionItems 共用）。
 * 未掛載時 validateLocator 產出錯誤 log + 鏈路快照並拋錯。
 */
async function waitCompositeMounted(options: {
  domPage: Locator;
  compositeRef: string;
  timeoutMs: number;
}): Promise<Locator> {
  const { domPage, compositeRef, timeoutMs } = options;
  const composite = getCollectionComposite({ parentLocator: domPage, compositeRef });
  const mounted = await waitForLocatorState({ locator: composite, state: 'visible', timeoutMs });
  if (!mounted) {
    await validateLocator({ locator: composite, level: 'L3:CollectionComposite', selector: `[id="${compositeRef}"]`, parentLocator: domPage });
    throw new Error(`[fillCollectionItem] collection-composite 容器 [id="${compositeRef}"] 未掛載（等待 ${timeoutMs}ms）`);
  }
  await validateLocator({ locator: composite, level: 'L3:CollectionComposite', selector: `[id="${compositeRef}"]`, parentLocator: domPage });
  return composite;
}

/**
 * 填寫 collection-composite 的單個成員項（對標 fillTableRow）。
 *
 * 項解析三選一：anchors 交集唯一定位 / itemIndex / 預設第一項（單項頁常規情境）。
 * 定位後復用 fillForm（L4/L5、組件 handler、hooks、vIf 語義全部照舊）。
 *
 * @returns 成員面板 Locator（供調用方後續斷言/檢查）
 */
export async function fillCollectionItem(options: FillCollectionItemOptions): Promise<Locator> {
  const { domPage, compositeRef, memberPanelRef, fields, values, itemIndex, anchors, timeoutMs = COMPOSITE_MOUNT_CONFIRM_MS, customHandlers, hooks, itemHooks } = options;

  const composite = await waitCompositeMounted({ domPage, compositeRef, timeoutMs });
  const items = getCollectionItems({ composite });

  // ── 項解析（anchors 優先 → itemIndex → 預設第一項）──
  let resolvedIndex: number;
  if (anchors && anchors.length > 0) {
    const resolved = resolveAnchorFieldRefs(anchors, fields);
    const count = await items.count();
    const matched: number[] = [];
    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      let ok = true;
      for (const a of resolved) {
        if ((await item.locator(anchorSelectorOf(a.fieldRef, a.text, a.componentType)).first().count()) === 0) {
          ok = false;
          break;
        }
      }
      if (ok) matched.push(i);
    }
    if (matched.length === 0) {
      throw new Error(`[fillCollectionItem] anchors 0 命中（${describeAnchors(resolved)}；項數=${count}）`);
    }
    if (matched.length > 1) {
      throw new Error(`[fillCollectionItem] anchors 交集命中 ${matched.length} 項（${describeAnchors(resolved)}），請補充 anchor 條件唯一定位`);
    }
    resolvedIndex = matched[0];
  } else {
    resolvedIndex = itemIndex ?? 0;
  }

  const item = items.nth(resolvedIndex);
  await item.waitFor({ state: 'attached', timeout: timeoutMs }).catch(() => {});
  // validateLocator 只記診斷不拋錯：項不存在（越界/0 項）在此顯式拋出，避免錯誤延後到面板層失真
  if ((await item.count()) === 0) {
    await validateLocator({ locator: item, level: 'L4:CollectionItem', selector: `${COLLECTION_ITEM_FORM_SELECTOR}.nth(${resolvedIndex})`, parentLocator: composite });
    throw new Error(`[fillCollectionItem] 項不存在：索引 ${resolvedIndex}（當前項數 ${await items.count()}）`);
  }
  await validateLocator({ locator: item, level: 'L4:CollectionItem', selector: `${COLLECTION_ITEM_FORM_SELECTOR}.nth(${resolvedIndex})`, parentLocator: composite });

  // ── 成員面板（項 scope 內恰 1 個）──
  const memberPanel = getCollectionItemPanel({ item, memberPanelRef });
  const panelVisible = await waitForLocatorState({ locator: memberPanel, state: 'visible', timeoutMs });
  if (!panelVisible) {
    await validateLocator({ locator: memberPanel, level: 'L3:CollectionItem', selector: `[id="${memberPanelRef}"]`, parentLocator: composite });
    throw new Error(`[fillCollectionItem] 成員面板 [id="${memberPanelRef}"] 未掛載（項 ${resolvedIndex}，等待 ${timeoutMs}ms）`);
  }

  const ctx: CollectionItemHookContext = { composite, item, itemIndex: resolvedIndex, memberPanelRef };
  await itemHooks?.onBeforeItem?.(ctx);
  await fillForm({ formPanel: memberPanel, fields, values, customHandlers, hooks });
  await itemHooks?.onAfterItem?.(ctx);
  return memberPanel;
}

/**
 * 填寫 collection-composite 的多個成員項（對標 fillTable；無 editTrigger——項常駐可編輯）。
 *
 * rows 對應單一成員面板的欄位（本函數由該面板的 PO 方法/調用承載）；一項多面板時先建立項，
 * 再按 itemIndex 對齊逐面板補值。新增節奏鏡像 fillTable：clickAdd 給定時，
 * i > 0 或空表第一行 → 執行 clickAdd → 等新項 attached（15s）→ 按 index 填。
 */
export async function fillCollectionItems(options: FillCollectionItemsOptions): Promise<void> {
  const { domPage, compositeRef, memberPanelRef, fields, rows, clickAdd, timeoutMs = COMPOSITE_MOUNT_CONFIRM_MS, customHandlers, hooks, itemHooks } = options;

  const composite = await waitCompositeMounted({ domPage, compositeRef, timeoutMs });
  const items = getCollectionItems({ composite });

  for (let i = 0; i < rows.length; i++) {
    if (clickAdd && (i > 0 || (await items.count()) === 0)) {
      await clickAdd();
      await items.nth(i).waitFor({ state: 'attached', timeout: NEW_ITEM_MOUNT_MS });
    }
    await fillCollectionItem({
      domPage, compositeRef, memberPanelRef, fields,
      values: rows[i] ?? {}, itemIndex: i,
      timeoutMs, customHandlers, hooks, itemHooks,
    });
  }
}
