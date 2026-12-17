/**
 * 統一分派入口：依組件類型分派
 */
import { Locator } from '@playwright/test';
import type { ComponentHandler, FillSource } from '../types';
import { loadProjectExtension } from '../extension-loader';
import { fillText } from './text';
import { fillSelect } from './select';
import { fillDate } from './date';
import { fillTree } from './tree';
import { fillRadio } from './radio';
import { fillTextarea } from './textarea';
import { fillSwitch } from './switch';

export interface FillByTypeOptions {
  locator: Locator;
  value: unknown;
  componentType: string;
  componentName?: string;
  customHandlers?: Record<string, ComponentHandler>;
  /**
   * 填寫來源（L4 容器語義）：`fillForm` 傳 'formItem'、`fillTable`/`fillTableRow` 傳 'tableCell'。
   * 終端輸入函數據此區分「表單項 / 行內 cell」（如 textarea 的 CellInputDialog 僅行內會彈）。
   * 缺省＝調用端不在已知鏈路上，由終端函數自行 DOM 兜底判別。
   */
  source?: FillSource;
}

/**
 * 依組件類型分派到對應的輸入函數。
 *
 * 通用組件（text/select/date/tree 等）直接處理。
 * 自定義組件通過 customHandlers 參數注入處理邏輯。
 *
 * @param locator         已定位的組件 Locator（L4 輸出）
 * @param value           輸入值
 * @param componentType   組件類型（text/select/date/radio/tree/textarea/...）
 * @param componentName   組件名稱（可選，用於匹配 customHandlers）
 * @param customHandlers  自定義組件處理器映射（可選，業務層注入）
 * @param source          填寫來源（L4 容器語義，可選；見 FillSource）
 */
export async function fillByType(options: FillByTypeOptions): Promise<void> {
  const { locator, value, componentType, componentName, customHandlers, source } = options;
  const strValue = String(value);

  // 自定義組件處理器解析：顯式 customHandlers 參數優先；
  // 缺省時依 dirs.pageObjectExtensions lazy 載入消費方擴充模組（custom-input-handlers.customComponentHandlers）
  const handlers = componentName
    ? (customHandlers ?? loadProjectExtension<Record<string, ComponentHandler>>('custom-input-handlers', 'customComponentHandlers'))
    : customHandlers;

  // 優先檢查自定義組件處理器
  if (componentName && handlers?.[componentName]) {
    await handlers[componentName](locator, strValue);
    return;
  }

  // 通用組件處理
  switch (componentType) {
    case 'text':
    case 'input':
    case 'decimal':
    case 'number':
    case 'fuzzy-predicate':
      return fillText({ locator, value: strValue });
    case 'select':
      return fillSelect({ locator, value: strValue });
    case 'date':
      return fillDate({ locator, value: strValue });
    case 'radio':
    case 'radio-button':
    case 'wf-task-event':
      return fillRadio({ locator, value: strValue });
    case 'tree':
    case 'base-tree':
    case 'cascader':
      return fillTree({ locator, value: strValue });
    case 'textarea':
      return fillTextarea({ locator, value: strValue, source });
    case 'wf-task-handled':
      return fillRadio({ locator, value: strValue });
    case 'switch':
    case 'boolean-checkbox':
    case 'checkbox':
    case 'checkbox-button':
      return fillSwitch({ locator, value: strValue });
    default:
      throw new Error(
        `不支援的組件類型: ${componentType}` +
        (componentName ? `（customComponentName: ${componentName} 無已註冊 handler）` : '') +
        `。該組件可能為動態渲染組件（dynamic）或未註冊的自定義組件。\n` +
        `處理指引：skills/docs/custom-component-handling-guide.md —— ` +
        `① 用 skills/page-object-core/scripts/query-page-node.js 查節點與同 propertyPath 兄弟；` +
        `② 讀頁面 vue/Mix.js 確認實際渲染 tag；` +
        `③ 已知 tag（Element UI/原生 HTML）以欄位鉤子（defaultFieldHooks.onBeforeField）或 customComponentHandler 承接；未知 tag 且實現全倉找不到 → 詢問用戶`,
      );
  }
}
