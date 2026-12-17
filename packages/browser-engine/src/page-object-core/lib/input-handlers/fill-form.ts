/**
 * 表單填寫（整體）
 */
import { Locator } from '@playwright/test';
import type { FormField, ComponentHandler } from '../types';
import { getFormItem, getFormInput } from '../locator';
import { validateLocator } from '../locator-diagnostics';
import { fillByType } from './fill-by-type';
import { loadProjectExtension } from '../extension-loader';
import { waitForLocatorState } from '../wait-helpers';

/** L4 formItem 確認等待（ms）：表單項延遲掛載（wujie 渲染）時，
 *  先 waitFor visible 確認再驗證，避免顯示/隱藏切換途中 count 誤判。 */
const L4_FORM_ITEM_CONFIRM_MS = 3000;

export interface FillFormOptions {
  formPanel: Locator;
  fields: FormField[];
  values: Record<string, unknown>;
  /**
   * 自定義組件處理器映射（由 Page Object 注入）。
   */
  customHandlers?: Record<string, ComponentHandler>;
  /**
   * 欄位級回調：每個欄位填寫前 / 後由外部控制觸發（檢查與確認用）。
   * 由調用方（如案例2 診斷）傳入，於 fillByType 前後各 call 一次。
   * 優先序：顯式 hooks > 註冊槽（setDefaultFieldHooks）> 依 dirs.pageObjectExtensions lazy 載入之 custom-hooks。
   */
  hooks?: FieldHooks;
}

/**
 * 欄位級回調上下文：提供「本次填寫的欄位身分、解析後值、所在容器」，
 * 供外部在填寫前 / 後檢查該欄 DOM 狀態（例如確認值是否真正落地、行是否仍處於編輯狀態），
 * 或在填寫前改寫將填入的值（onBeforeField 修改 ctx.value 即生效；
 * 回傳 false 則表示鉤子已自行完成該欄位填寫，後續 component 定位與原填寫邏輯一律跳過）。
 */
export interface FieldHookContext {
  /** 欄位 ref（field.id / col.id） */
  fieldRef: string;
  /** 欄位中文標籤（field.label / col.label） */
  fieldLabel: string;
  /** 屬性路徑（field.propertyPath / col.propertyPath，如 'nextReviewUser.id'）；供增強邏輯判別欄位語意 */
  propertyPath?: string;
  /** 組件類型（select/tree/radio/...） */
  componentType?: string;
  /** 自訂組件名稱（customComponentName，可選） */
  customComponentName?: string;
  /** 解析後（含 ${account} 替換）的填寫值；onBeforeField 可改寫，fillByType 以改寫後值填入 */
  value: string;
  /** 僅表格填寫有值：行索引 */
  rowIndex?: number;
  /** 填寫範圍容器（表單項 formItem / 表格 cell），供外部檢查其 DOM 狀態 */
  container: Locator;
}

/**
 * 欄位級回調集合。
 * - onBeforeField：fillByType 之前觸發（可改寫 ctx.value；回傳 false 表示已自行處理，跳過後續原邏輯）
 * - onAfterField：fillByType 完成之後觸發（可用於確認值是否真正落地）
 */
export interface FieldHooks {
  onBeforeField?: (ctx: FieldHookContext) => Promise<false | void> | false | void;
  onAfterField?: (ctx: FieldHookContext) => Promise<void> | void;
}

// ============================================================================
// 預設欄位鉤子解析（註冊槽 + 消費方擴充 lazy 載入）
// ============================================================================

/** 進程級註冊槽（顯式註冊優先於 lazy 載入；測試 / 特殊入口用） */
let defaultFieldHooks: FieldHooks | undefined;
export function setDefaultFieldHooks(hooks: FieldHooks | undefined): void {
  defaultFieldHooks = hooks;
}

let lazyHooks: FieldHooks | undefined;
let lazyHooksTried = false;

/**
 * 解析本次要用的欄位鉤子：
 *   1. 呼叫端顯式傳入的 hooks（診斷 / 覆寫）
 *   2. setDefaultFieldHooks 註冊槽
 *   3. 依 config/project.json dirs.pageObjectExtensions lazy 載入之 custom-hooks.defaultFieldHooks
 *      （有檔用檔；缺檔/失敗 → undefined = 原邏輯）
 */
export function resolveFieldHooks(hooks?: FieldHooks): FieldHooks | undefined {
  if (hooks) return hooks;
  if (defaultFieldHooks) return defaultFieldHooks;
  if (!lazyHooksTried) {
    lazyHooksTried = true;
    lazyHooks = loadProjectExtension<FieldHooks>('custom-hooks', 'defaultFieldHooks');
  }
  return lazyHooks;
}

/**
 * 取 Locator selector 鏈的最內層描述（用於 L3 前置驗證的 log）。
 */
export function innermostSelectorOf(locator: Locator): string {
  const desc = locator.toString();
  const m = desc.match(/locator\('((?:\\.|[^'\\])*)'\)/g);
  if (!m || m.length === 0) return desc;
  const last = m[m.length - 1].replace(/^locator\('|'\)$/g, '') || desc;
  return last;
}

/**
 * 填寫整個表單（一個表單一個方法）。
 *
 * 六層定位（L4 表單項 → L5 表單終端）：
 * 先 getFormItem({ panel, fieldRef }) 收斂到表單項容器，再 getComponent({ container: formItem, componentRef }) 取輸入組件。
 * 同 id 在搜尋面板 / 表單 / 子表單間可能重複，先收斂到容器杜絕誤中其他面板的同 id 元素。
 * 跳過值為空或 null 的欄位。
 *
 * @param formPanel  L3 輸出的表單面板 Locator
 * @param fields     pageModel 的 formFields 定義
 * @param values     資料集（ref → value）
 */
export async function fillForm(options: FillFormOptions): Promise<void> {
  const { formPanel, fields, values, customHandlers, hooks } = options;
  // Locator 錯誤定位機制：L3 前置驗證（panel 本身缺失時自動 flush 快照）
  await validateLocator({ locator: formPanel, level: 'L3:FormPanel', selector: innermostSelectorOf(formPanel), parentLocator: formPanel });
  // 解析本次欄位鉤子（顯式 > 註冊槽 > lazy 擴充），一次解析、全表單共用
  const activeHooks = resolveFieldHooks(hooks);

  for (const field of fields) {
    const value = values[field.ref] ?? values[field.label] ?? values[field.propertyPath ?? ''];
    if (value == null || value === '') continue;
    // L4 表單項定位：以 formItem 自身 id（`item` + 組件 id，toto 固定約定）定位。
    // ⚠️ 不能立即 count()===0 就判別：頁面/欄位可能尚未載入（wujie 渲染延遲）或在
    //    顯示/隱藏切換中——先 waitFor visible 確認（達標即提前返回），再驗證診斷。
    //    已無 label fallback：formItem id 固定生成，找不到即為真缺失（快照診斷定位）。
    const formItem = getFormItem({ panel: formPanel, fieldRef: field.id });
    await formItem.first().waitFor({ state: 'visible', timeout: L4_FORM_ITEM_CONFIRM_MS }).catch(() => {});
    await validateLocator({ locator: formItem, level: 'L4:FormItem', selector: innermostSelectorOf(formItem), parentLocator: formPanel });
    const ctx: FieldHookContext = {
      fieldRef: field.id, fieldLabel: field.label,
      propertyPath: field.propertyPath, componentType: field.componentType,
      customComponentName: field.customComponentName,
      value: String(value), container: formItem,
    };
    // onBeforeField 回傳 false → 已由鉤子自行完成填寫，跳過 component 定位與原填寫邏輯
    if ((await activeHooks?.onBeforeField?.(ctx)) === false) {
      await activeHooks?.onAfterField?.(ctx);
      continue;
    }
    // L5 表單終端：在 formItem 內以 id 找輸入組件。先 waitFor visible 確認（組件可能
    // 延遲掛載 / 顯示隱藏切換中，不能立即 count 就 fallback）；確認失敗（dynamic 卡片
    // 等無 id 輸入組件）→ fallback formItem 的 .el-form-item__content 內容層。
    const component = await getFormInput({ formItem, componentRef: field.id });
    await fillByType({ locator: component, value: ctx.value, componentType: field.componentType, componentName: field.customComponentName, customHandlers, source: 'formItem' });
    await activeHooks?.onAfterField?.(ctx);
  }
}
