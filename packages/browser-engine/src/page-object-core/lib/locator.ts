/**
 * 六層定位純函數庫
 *
 * 每個函數只負責一層定位，返回 Locator，不做任何操作。
 *
 * 表單鏈：getComponent(getFormItem(getPanel(getDomPage({ page, pageId }), { panelRef }), { fieldRef }), { componentRef })
 * 表格鏈：getComponent(getCell(getRow(getPanel(getDomPage({ page, pageId }), { panelRef }), { anchors, colIdMap }), { colId, colIdMap }), { componentRef })
 * 頁面級按鈕：getComponent(getPanel(getDomPage({ page, pageId }), { panelRef }), { componentRef })
 * 行內按鈕：getRowComponent(getRow(getPanel(getDomPage({ page, pageId }), { panelRef }), { anchors, colIdMap }), { refPrefix })
 *
 * 規範依據：page-object-refactoring-plan.md §3 六層定位設計
 * 四大鐵律-定位鐵律：僅使用 data-page-id / [id] 定位，禁止 XPath、動態 Class、nth-child（行索引僅限已過濾列表 / 新增行兜底）。
 * 四大鐵律-等待鐵律：定位函數不包含任何等待邏輯。
 *
 * ## 錯誤處理
 *
 * 提供兩套 API：
 * 1. **同步函數**（getDomPage / getPanel / ...）：向後兼容，返回 Locator 不做驗證。
 * 2. **異步 Checked 函數**（getDomPageChecked / getPanelChecked / ...）：
 *    每層定位後立即驗證元素數量，不符合時 log 錯誤 + 上層 DOM 快照。
 *    用於新建代碼或需要定位診斷的場景。
 *
 * 用法：
 *   // 同步（向後兼容）
 *   const panel = getPanel(getDomPage({ page, pageId }), { panelRef });
 *
 *   // 異步帶驗證（推薦用於新建代碼）
 *   const domPage = await getDomPageChecked({ page, pageId });
 *   const panel = await getPanelChecked({ domPage, panelRef, parentLocator: domPage });
 *   // 無需手動 flush：Checked 函數在定位異常時會自動 flush 快照
 */
import type { Page, Locator } from '@playwright/test';
import { createHash } from 'node:crypto';
import { logLocatorError, flushLocatorSnapshots, validateLocator } from './locator-diagnostics';
import type { LocatorErrorInfo, LogLocatorErrorOptions, ValidateLocatorOptions } from './locator-diagnostics';
import { pollUntil } from '../../shared/runtime';

// ============================================================================
// Options 介面（所有 2+ 參數函數統一使用單一 options object）
// ============================================================================

/** getDomPage 選項 */
export interface GetDomPageOptions {
  /** Playwright Page */
  page: Page;
  /** 頁面 ID（pageModel.model.id 或 pageModel.pageModel.id） */
  pageId: string;
}

/** getPanel 選項 */
export interface GetPanelOptions {
  /** L2 輸出的 DOM 頁面 Locator */
  domPage: Locator;
  /** 面板 id（form-panel 或 table 的 ref） */
  panelRef: string;
}

/** getFormItem 選項 */
export interface GetFormItemOptions {
  /** L3 輸出的表單面板 Locator */
  panel: Locator;
  /** 欄位 id（模型組件 id；DOM 表單項自身 id = item + 組件 id） */
  fieldRef: string;
}

/** getFormInput 選項（L5 表單終端解析：輸入組件 → content 層 fallback） */
export interface GetFormInputOptions {
  /** L4 輸出的表單項容器 Locator */
  formItem: Locator;
  /** 組件 id（模型欄位 id；DOM 輸入組件自身 id） */
  componentRef: string;
  /** 等輸入組件可見的最長時限（ms）。組件延遲掛載（wujie 渲染 / 顯示隱藏切換）時，
   *  是否出現需以 waitFor 確認，不能立即 count() 就 fallback。 */
  timeout?: number;
}

/**
 * toto 約定：`.el-form-item` 自身 id = `item` + 組件 id（首字母大寫化）。
 * DOM 實測（2026-09-04 快照）：
 *  - 一般欄位：組件 id `sAKrCRmKn3Iva` → `.el-form-item id="itemSAKrCRmKn3Iva"`（內層
 *    `.el-radio-group id="sAKrCRmKn3Iva"` 與 `<label for="sAKrCRmKn3Iva">` 為原始小寫 id）；
 *  - dynamic 卡片：組件 id `eBL2WiywTWWbN` → `.el-form-item id="itemEBL2WiywTWWbN"`。
 * 寫死於 core（所有業務同一平台）。
 */
export const FORM_ITEM_ID_PREFIX = 'item';

/** Escape a value for use inside a CSS quoted string attribute or Playwright text pseudo. */
function cssString(value: string): string {
  let escaped = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (character === '\\') escaped += '\\\\';
    else if (character === '"') escaped += '\\"';
    else if (character === '\n') escaped += '\\a ';
    else if (character === '\r') escaped += '\\d ';
    else if (character === '\f') escaped += '\\c ';
    else if (codePoint === 0) escaped += '\\fffd ';
    else if (codePoint < 0x20 || codePoint === 0x7f) escaped += `\\${codePoint.toString(16)} `;
    else escaped += character;
  }
  return escaped;
}

/** The text path intentionally trims boundaries and preserves non-whitespace characters/case. */
function trimAnchor(value: string): string { return value.trim(); }

const EXACT_ROW_SELECTOR_NAMESPACE = 'totoExactRow_';
const EXACT_ROW_SELECTOR_REGISTRY = Symbol.for('toto.browser-engine.selector-registry.v1');
interface ExactRowSelectorState {
  fingerprint: string;
  selectorName: string;
  registration: Promise<void>;
  ready: boolean;
}
interface ParentSelectorRegistry {
  register: (...args: any[]) => Promise<void>;
}
type SelectorRegistrationMap = Map<string, ExactRowSelectorState>;
let activeSelectorRegistration: ExactRowSelectorState | undefined;

/** Playwright serializes this function into the selector engine, so it must stay self-contained. */
function exactRowSelectorEngine() {
  return {
    queryAll(root: ParentNode, selector: string): Element[] {
      let anchors: Array<{ colId: string; value: string }>;
      try {
        anchors = JSON.parse(selector);
      } catch {
        throw new Error('totoExactRow selector arguments must be JSON');
      }
      if (!Array.isArray(anchors) || anchors.length === 0 || anchors.some((anchor) =>
        !anchor || typeof anchor.colId !== 'string' || !anchor.colId || typeof anchor.value !== 'string'
      )) {
        throw new Error('totoExactRow requires non-empty {colId,value} anchors');
      }

      const rows = Array.from(root.querySelectorAll('tbody tr'));
      return rows.filter((row) => anchors.every((anchor) => {
        const cells = Array.from(row.querySelectorAll('[data-colid]'))
          .filter((cell) => cell.getAttribute('data-colid') === anchor.colId);
        if (cells.length !== 1) return false;
        const cell = cells[0];
        const controls = Array.from(cell.querySelectorAll('input,textarea,select')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>;
        if (controls.length > 0) {
          // Live properties are authoritative as a group. Empty or mixed controls cannot
          // be rescued by stale attributes, labels, or titles.
          return controls.every((control) => typeof control.value === 'string' && control.value.trim() === anchor.value);
        }

        const text = cell.textContent ?? '';
        if (text.trim() === anchor.value) return true;
        const titleNodes = [cell, ...Array.from(cell.querySelectorAll('[title]'))];
        const titles = titleNodes
          .map((node) => node.getAttribute('title'))
          .filter((title): title is string => title !== null && title.trim() !== '')
          .map((title) => title.trim());
        return titles.length > 0 && titles.every((title) => title === anchor.value);
      }));
    },
  };
}

function registrationMapFor(parentSelectors: ParentSelectorRegistry): SelectorRegistrationMap {
  const host = parentSelectors as unknown as Record<symbol, unknown>;
  const existing = host[EXACT_ROW_SELECTOR_REGISTRY];
  if (existing !== undefined) {
    if (!(existing instanceof Map)) throw new Error('[prepareSelectors] 父 selectors 注册表状态无效');
    return existing as SelectorRegistrationMap;
  }
  const registrations: SelectorRegistrationMap = new Map();
  Object.defineProperty(host, EXACT_ROW_SELECTOR_REGISTRY, { value: registrations, enumerable: false });
  return registrations;
}

/** Register through the parent-owned Playwright driver, shared across copied snapshots. */
export async function prepareSelectors(parentSelectors: ParentSelectorRegistry): Promise<void> {
  if (!parentSelectors || typeof parentSelectors.register !== 'function') {
    throw new Error('[prepareSelectors] 必须注入父进程 Playwright selectors 注册接口');
  }
  const fingerprint = createHash('sha256').update(exactRowSelectorEngine.toString()).digest('hex');
  const selectorName = EXACT_ROW_SELECTOR_NAMESPACE + fingerprint;
  const registrations = registrationMapFor(parentSelectors);
  let state = registrations.get(fingerprint);
  if (!state) {
    state = { fingerprint, selectorName, registration: Promise.resolve(), ready: false };
    registrations.set(fingerprint, state);
    state.registration = Promise.resolve()
      .then(() => parentSelectors.register(selectorName, exactRowSelectorEngine, { contentScript: true }))
      .then(() => { state!.ready = true; })
      .catch((error) => {
        throw new Error('[prepareSelectors] failed to register ' + selectorName, { cause: error });
      });
  } else if (state.fingerprint !== fingerprint || state.selectorName !== selectorName) {
    throw new Error('[prepareSelectors] 父 selectors 注册状态与实现指纹不一致');
  }
  activeSelectorRegistration = state;
  await state.registration;
}

/**
 * collection-composite 成員項（行級 el-form）選擇器。
 *
 * toto 約定（TotoCollectionComposite.ensureFormRef）：行 form id = `<rowId>-Form`；
 * rowId 對新建行為客戶端 uuid，不可作定位依據，故以 id 後綴枚舉
 *（屬 id 屬性匹配，同 getRowComponent 的 `[id^="前綴$$"]` 先例；約定登記於 skills/docs/page-object-locator-rules.md）。
 */
export const COLLECTION_ITEM_FORM_SELECTOR = '.el-form[id$="-Form"]';

/** 組件 id → DOM 表單項自身 id（`item` + 首字母大寫化後綴）。 */
export function formItemIdOf(fieldRef: string): string {
  return FORM_ITEM_ID_PREFIX + (fieldRef.charAt(0).toUpperCase() + fieldRef.slice(1));
}

/** getComponent 選項 */
export interface GetComponentOptions {
  /**
   * 範圍 Locator
   * - L4 FormItem（表單）
   * - L5 Cell（表格，由 getCell 以 data-colid 定位）
   * - L2 DOM Page / L3 Panel（頁面級按鈕，例外路徑）
   */
  container: Locator;
  /** 組件 id（model column id） */
  componentRef: string;
  /** 上層 Locator（可選，僅用於定位失敗時的診斷快照；實現於 getComponent 解構使用） */
  parentLocator?: Locator;
}

/** getRowComponent 選項 */
export interface GetRowComponentOptions {
  /** L4 資料行 Locator（getRow / getRowByIndex 輸出） */
  row: Locator;
  /** 靜態 ref 前綴（models/page/*.json 中 table-actions-column 子樹按鈕的 ref） */
  refPrefix: string;
}

/** getRow 選項 */
export interface GetRowOptions {
  /** L3 輸出的表格面板 Locator */
  panel: Locator;
  /** 條件陣列 [{ colId, text }]：以 columnId 映射到 data-colid，逐列精確匹配完整业务键后取交集 */
  anchors: Array<{ colId: string; text: string }>;
  /** columnId → data-colid 映射（運行時獲取） */
  colIdMap: Record<string, string>;
  /** BrowserHost always supplies exact; unsupported matching modes are rejected. */
  anchorMatch?: 'exact';
}

/** getRowByIndex 選項 */
export interface GetRowByIndexOptions {
  /** L3 輸出的表格面板 Locator */
  panel: Locator;
  /** 行索引（0-based，tbody 內的資料行） */
  rowIndex: number;
}

/** getCell 選項 */
export interface GetCellOptions {
  /** 資料行 Locator（getRow / getRowByIndex 輸出） */
  row: Locator;
  /** 列 id（模型中的 columnId，如 "elUDSpCC7rhUh"） */
  colId: string;
  /** columnId → data-colid 映射（運行時獲取） */
  colIdMap: Record<string, string>;
}

/** getCollectionComposite 選項 */
export interface GetCollectionCompositeOptions {
  /** 容器所在範圍（通常為 L2 domPage） */
  parentLocator: Locator;
  /** 容器 id（模型 collection-composite 節點 id，如 panel_ybKCCdEk94EeX） */
  compositeRef: string;
}

/** getCollectionItems 選項 */
export interface GetCollectionItemsOptions {
  /** 容器 Locator（getCollectionComposite 輸出） */
  composite: Locator;
}

/** getCollectionItemPanel 選項 */
export interface GetCollectionItemPanelOptions {
  /** 項 Locator（getCollectionItems().nth(i) 輸出） */
  item: Locator;
  /** 成員面板 id（模型 nested form-panel 節點 id） */
  memberPanelRef: string;
}

/** getDomPageChecked 選項 */
export interface GetDomPageCheckedOptions {
  /** Playwright Page */
  page: Page;
  /** 頁面 ID */
  pageId: string;
}

/** getPanelChecked 選項 */
export interface GetPanelCheckedOptions {
  /** L2 輸出的 DOM 頁面 Locator */
  domPage: Locator;
  /** 面板 id */
  panelRef: string;
  /** 上層 Locator（用於 HTML 快照，通常傳 domPage） */
  parentLocator?: Locator;
}

/** getFormItemChecked 選項 */
export interface GetFormItemCheckedOptions {
  /** L3 輸出的表單面板 Locator */
  panel: Locator;
  /** 欄位 id（模型組件 id；DOM 表單項自身 id = item + 組件 id） */
  fieldRef: string;
  /** 上層 Locator（用於 HTML 快照，通常傳 panel） */
  parentLocator?: Locator;
}

/** getRowChecked 選項 */
export interface GetRowCheckedOptions {
  /** L3 輸出的表格面板 Locator */
  panel: Locator;
  /** 條件陣列 [{ colId, text }] */
  anchors: Array<{ colId: string; text: string }>;
  /** columnId → data-colid 映射 */
  colIdMap: Record<string, string>;
  /** BrowserHost always supplies exact; unsupported matching modes are rejected. */
  anchorMatch?: 'exact';
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
}

/** getRowByIndexChecked 選項 */
export interface GetRowByIndexCheckedOptions {
  /** L3 輸出的表格面板 Locator */
  panel: Locator;
  /** 行索引（0-based） */
  rowIndex: number;
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
}

/** getComponentChecked 選項 */
export interface GetComponentCheckedOptions {
  /** 範圍 Locator */
  container: Locator;
  /** 組件 id */
  componentRef: string;
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
}

/** getCellChecked 選項 */
export interface GetCellCheckedOptions {
  /** 資料行 Locator */
  row: Locator;
  /** 列 id（模型中的 columnId） */
  colId: string;
  /** columnId → data-colid 映射 */
  colIdMap: Record<string, string>;
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
}

/** getRowComponentChecked 選項 */
export interface GetRowComponentCheckedOptions {
  /** 資料行 Locator */
  row: Locator;
  /** 靜態 ref 前綴 */
  refPrefix: string;
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
}

/** getRowCheckboxChecked 選項 */
export interface GetRowCheckboxCheckedOptions {
  /** 資料行 Locator */
  row: Locator;
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
}

/** debugLocator 選項 */
export interface DebugLocatorOptions {
  /** 要驗證的 Locator */
  locator: Locator;
  /** 層級名稱（如 'L3:Panel'） */
  level: string;
  /** CSS selector（用於錯誤訊息） */
  selector: string;
  /** 上層 Locator（用於 HTML 快照） */
  parentLocator?: Locator;
  /** true=恰好 1 個（預設），false=至少 1 個 */
  exact?: boolean;
  /** 截圖路徑 */
  screenshot?: string;
}

// ============================================================================
// L2: DOM Page
// ============================================================================

/**
 * 調試用：驗證 locator 並 log 詳細信息（元素數量、HTML 快照）。
 *
 * 用法：
 *   const panel = getPanel(domPage, 'panel_xxx');
 *   await debugLocator({ locator: panel, level: 'L3:Panel', selector: 'panel_xxx', parentLocator: domPage });
 */
export async function debugLocator(options: DebugLocatorOptions): Promise<void> {
  const { locator, level, selector, parentLocator, exact: exactOpt } = options;
  const count = await locator.count();
  const exact = exactOpt ?? true;

  if (count === 0) {
    logLocatorError({ info: { level, selector, count: 0, expected: exact ? 'exactly 1' : 'at least 1' }, parentLocator });
  } else if (exact && count > 1) {
    logLocatorError({ info: { level, selector, count, expected: 'exactly 1' }, parentLocator });
  } else {
    console.log(`[Locator:${level}] ✓ 找到 ${count} 個元素 | selector="${selector}"`);
  }

  // 收集快照
  await flushLocatorSnapshots();
}

/**
 * 調試用：驗證整個定位鏈（從 L2 到 L6）。
 */
export async function debugLocatorChain(
  chain: Array<{ level: string; locator: Locator; selector: string; parent?: Locator }>,
): Promise<void> {
  for (const { level, locator, selector, parent } of chain) {
    await debugLocator({ locator, level, selector, parentLocator: parent, exact: true });
  }
  await flushLocatorSnapshots();
}

/**
 * L2: 定位到 DOM 頁面根（wujie open shadow DOM 內）。
 *
 * 無界微前端架構下，頁面內容在宿主主文檔的 open shadow DOM，
 * 直接用 page.locator() 穿透定位，無需 frameLocator。
 */
export function getDomPage(options: GetDomPageOptions): Locator {
  const { page, pageId } = options;
  return page.locator(`[id="${cssString(pageId)}"]`);
}

// ============================================================================
// L3: Panel
// ============================================================================

/**
 * L3: 定位到面板（表單 / 表格）。
 */
export function getPanel(options: GetPanelOptions): Locator {
  const { domPage, panelRef } = options;
  return domPage.locator(`[id="${cssString(panelRef)}"]`);
}

// ============================================================================
// L4: 容器項（表單項 / 資料行）
// ============================================================================

/**
 * L4-表單: 定位到表單項容器（el-form-item）——以表單項「自身 id」定位。
 *
 * toto 約定：`.el-form-item` 自身的 id = `item` + 組件 id 首字母大寫（formItemIdOf），
 * 固定生成、與頁面載入時序無關。⚠️ 不允許以「內層輸入組件 id 反推表單項」
 * （`:has([id=...])` 的舊法在 dynamic 卡片等「無 id 輸入組件」欄位上必然失配）——
 * 表單項確認位置後，才在表單項內以 id 找輸入組件（見 getFormInput）。
 *
 * 使用方須注意：本函數只建 Locator 不含等待；判別「表單項是否存在 / 是否載入」時，
 * 先 waitFor visible 再 count（見 fillForm），避免顯示/隱藏切換途中誤判。
 */
export function getFormItem(options: GetFormItemOptions): Locator {
  const { panel, fieldRef } = options;
  return panel.locator(`.el-form-item[id="${cssString(formItemIdOf(fieldRef))}"]`);
}

/**
 * L5-表單終端: 在表單項內以 id 找輸入組件；找不到（dynamic 卡片等無 id 輸入組件）
 * 先 waitFor 確認（組件可能延遲掛載 / 顯示隱藏切換中），確認失敗才 fallback
 * `.el-form-item__content` 內容層（卡片容器所在，供 custom-hooks / fillByType 操作）。
 *
 * ⚠️ 不能立即 count()===0 就 fallback：頁面/欄位可能尚未載入（wujie 渲染延遲），
 *   輸入組件的「出現」須以 waitFor（預設 3s，出現即提前返回）確認，避免誤切 content 層。
 *
 * @param options.formItem     L4 輸出的表單項容器 Locator
 * @param options.componentRef 組件 id（模型欄位 id；DOM 輸入組件自身 id）
 * @param options.timeout      等輸入組件可見的最長時限（ms，預設 3000）
 * @returns                     輸入組件 Locator；確認不存在時為 .el-form-item__content
 */
export async function getFormInput(options: GetFormInputOptions): Promise<Locator> {
  const { formItem, componentRef, timeout = 3000 } = options;
  const control = formItem.locator(`[id="${cssString(componentRef)}"]`);
  const visible = await control.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
  const controlCount = await control.count();
  if (controlCount > 1) throw new Error(`[getFormInput] componentRef="${componentRef}" 匹配到 ${controlCount} 個控件`);
  if (visible && controlCount === 1) return control;
  console.log(`[Locator:L5:FormInput] 未找到輸入組件 [id="${componentRef}"]（等待 ${timeout}ms 確認），fallback .el-form-item__content`);
  const content = formItem.locator('.el-form-item__content');
  const contentCount = await content.count();
  if (contentCount !== 1) throw new Error(`[getFormInput] .el-form-item__content 預期唯一，實際 ${contentCount} 個`);
  return content;
}

/**
 * L4-表格: 定位資料行（精確 anchor，單列或複數列交集）。
 *
 * 依已知業務資料唯一定位（如「姓名列=張三」+「員工編號列=G001」），
 * 以各 anchor 列交集取得該行。用於回選 / 默認帶出 / 編輯既有記錄。
 * 禁止在未過濾的完整列表上憑空依索引定位（改走 record-locator 先搜尋）。
 *
 * vxe-table 的 cell 使用 data-colid 定位 anchor 列。
 * colIdMap 必須包含所有 anchor 的 colId，否則直接 throw。
 */
/**
 * L4-表格: 定位資料行（anchor 優先）。
 *
 * 以自定义 Playwright selector 每次动态扫描 tbody tr 和映射列。
 * 控件存在时，整组 live .value 属性是唯一权威；无控件时才比较完整文本或一致的 title。
 * 只 trim 边界空白，保留内部空格和大小写。Locator 每次重新求值，不使用静态属性或行序号。
 * `getRowChecked` 对零行或多行都会抛错，不用 `.first()` 隐藏业务键歧义。
 *
 * 空值 anchor：`text === ''`（空字串）表示「期望該欄位為空」——匹配完整文本為空，或整組
 * live 控件值都為空的行。用於某欄位在目標頁面為空、但仍需以其
 * 參與多維交集唯一定位的情境（如下游單頁明細表「親屬姓名(中文)」欄顯示空白）。
 *
 * @param options.panel    表格面板（L3 輸出）
 * @param options.anchors   anchor 條件（[{ colId, text }]，colId 為模型 columnId；text 為 '' 即期望該列空值）
 * @param options.colIdMap  columnId → data-colid 映射（運行時取自 Vue API）
 * @param options.anchorMatch BrowserHost 必須明確傳 `exact`；其他模式一律拒絕
 * @returns                 目標行 Locator
 */
export function getRow(options: GetRowOptions): Locator {
  const { panel, anchors, colIdMap, anchorMatch } = options;
  if (anchorMatch !== undefined && anchorMatch !== 'exact') {
    throw new Error(`[getRow] 不支持 anchorMatch=${String(anchorMatch)}；只允许精确业务键匹配`);
  }
  if (!Array.isArray(anchors) || anchors.length === 0) {
    throw new Error('[getRow] 至少需要一个精确业务键 anchor');
  }
  const registration = activeSelectorRegistration;
  if (!registration?.ready) {
    throw new Error('[getRow] 自定义精确行选择器尚未初始化；请先 await core.prepareSelectors(parentSelectors)');
  }
  const selectorAnchors = anchors.map(({ colId, text }) => {
    const dataColid = colIdMap[colId];
    if (typeof dataColid !== 'string' || !dataColid) {
      throw new Error('[getRow] colIdMap 中找不到 columnId="' + colId + '" 的 data-colid 映射。');
    }
    return { colId: dataColid, value: trimAnchor(text) };
  });
  return panel.locator(registration.selectorName + '=' + JSON.stringify(selectorAnchors));
}

/**
 * L4-表格兜底: 定位資料行（依行索引）。
 *
 * 行索引僅允許用在「已搜尋過濾（僅餘目標記錄）」的表格面板內，
 * 或「新增空行後逐行填值」（fillTable 場景）；在此場景皆以 getRowByIndex 定位行。
 * 禁止在未過濾的完整列表上憑空依索引定位。
 */
export function getRowByIndex(options: GetRowByIndexOptions): Locator {
  const { panel, rowIndex } = options;
  return panel.locator('tbody tr').nth(rowIndex);
}

// ============================================================================
// vxe-table 列映射（columnId → data-colid）
// ============================================================================

/**
 * 通過 Vue 內部 API 獲取 columnId → data-colid 映射（帶緩存）。
 *
 * 實現方式：el.__vue__.getColumns()
 * - item.params.columnId = 模型列 id（如 "elUDSpCC7rhUh"）
 * - item.id = DOM data-colid（如 "col_44"）
 *
 * 接力注意：resolveTablePanel 可能已將 tablePanel 解析為 .vxe-table 根元素，
 * 此時直接在 tablePanel 上調用 Vue API，不再嵌套查找 .vxe-table 子元素。
 *
 * @param tablePanel  L3 輸出的表格面板 Locator（可能是 panel 容器或已解析的 vxe-table）
 * @returns           columnId → data-colid 映射
 */
export async function getColumnIdToColIdMap(tablePanel: Locator): Promise<Record<string, string>> {
  // 方案 1：直接在 tablePanel 上調用 Vue API
  // 處理 resolveTablePanel 已解析到 vxe-table 根元素的情況
  const directMap = await tryGetColumnMapFromVue(tablePanel);
  if (directMap && Object.keys(directMap).length > 0) return directMap;

  // 方案 2：在 tablePanel 內查找 .vxe-table 子元素
  // 處理 tablePanel 是 panel 容器（非 vxe-table）的情況
  const vxeTable = tablePanel.locator('.vxe-table').first();
  const childMap = await tryGetColumnMapFromVue(vxeTable);
  if (childMap && Object.keys(childMap).length > 0) return childMap;

  // 方案 3：DOM 解析（Vue API 不可用時的兜底）
  // 從 thead th 的 data-colid 屬性建立映射
  return await getColumnMapFromDom(tablePanel);
}

/**
 * 嘗試通過 Vue API 獲取列映射。
 * @param locator  vxe-table 或包含 vxe-table 的容器 Locator
 * @returns         columnId → data-colid 映射，失敗返回 null
 */
async function tryGetColumnMapFromVue(locator: Locator): Promise<Record<string, string> | null> {
  return locator.evaluate((el) => {
    const vue = (el as any).__vue__;
    if (!vue?.getColumns) return null;
    const columns = vue.getColumns();
    const map: Record<string, string> = {};
    for (const col of columns) {
      if (col.params?.columnId && col.id) {
        map[col.params.columnId] = col.id;
      }
    }
    return map;
  }).catch(() => null);
}

/**
 * DOM 解析兜底：從 thead th 的 data-colid 屬性建立 columnId → data-colid 映射。
 * vxe-table 的 <th data-colid="col_xx"> 與 columnId 的對應關係通過 DOM 結構推斷。
 */
async function getColumnMapFromDom(tablePanel: Locator): Promise<Record<string, string>> {
  try {
    const mapping = await tablePanel.evaluate((root) => {
      const map: Record<string, string> = {};
      const table = root.classList?.contains('vxe-table') ? root : root.querySelector('.vxe-table');
      if (!table) return map;
      const headerRow = table.querySelector('thead tr:last-child');
      if (!headerRow) return map;
      const cells = headerRow.querySelectorAll('th');
      cells.forEach((cell) => {
        const colid = cell.getAttribute('data-colid');
        if (colid) {
          // 以 data-colid 自身作為 key（無 columnId 可用時的最小映射）
          map[colid] = colid;
        }
      });
      return map;
    });
    return mapping ?? {};
  } catch {
    return {};
  }
}

// ============================================================================
// vxe-table 列映射緩存
// ============================================================================

/**
 * columnId → data-colid 映射緩存（WeakMap，按 tablePanel Locator 鍵）。
 * 同一個表格的列結構不會變，避免重複調用 Vue API。
 */
const columnIdToColIdMapCache = new WeakMap<Locator, Record<string, string>>();

/**
 * 獲取 columnId → data-colid 映射（帶緩存）。
 *
 * @param tablePanel  L3 輸出的表格面板 Locator
 * @returns           columnId → data-colid 映射
 */
export async function getColumnIdToColIdMapCached(
  tablePanel: Locator,
  opts: { waitMs?: number; intervalMs?: number } = {},
): Promise<Record<string, string>> {
  const cached = columnIdToColIdMapCache.get(tablePanel);
  if (cached) return cached;

  // 表格可能尚未掛載（Vue 實例還沒建立 / thead 還沒渲染）。此前三個方案全失敗時會
  // 靜默回傳 {}，呼叫方要到 getRow/getCell 才拿到「colIdMap keys: []」這種無解錯訊。
  // 改為輪詢直到拿到非空 map，讓短暫的掛載延遲自然吸收掉。
  const waitMs = opts.waitMs ?? 10000;
  const intervalMs = opts.intervalMs ?? 400;
  const map = await pollUntil({
    condition: async () => {
      const current = await getColumnIdToColIdMap(tablePanel);
      return Object.keys(current).length ? current : undefined;
    },
    timeoutMs: waitMs,
    intervalMs,
    description: '等待表格列映射掛載',
  });
  if (map) {
    columnIdToColIdMapCache.set(tablePanel, map);
    return map;
  }
  throw new Error(
    `[colIdMap] ${waitMs}ms 內表格仍未掛載（Vue getColumns 與 DOM thead 都取不到 data-colid）。` +
      ' 檢查 panelRef 是否指向實際表格，或表格載入是否被前一步動作阻斷',
  );
}

// ============================================================================
// L5: 終端範圍（表單 Component 終端 / 表格 Cell 範圍）
// ============================================================================

/**
 * L5 終端（表單/表格統一）: 在指定範圍內用 [id] 精確定位組件。
 */
export function getComponent(options: GetComponentOptions): Locator {
  const { container, componentRef } = options;
  return container.locator(`[id="${cssString(componentRef)}"]`);
}

/**
 * L5-表格: 定位行內單元格。
 *
 * Cell 是「範圍」，不是終端——真正操作的是 Cell 內的 Component（以 getComponent(cell, ref) 取得）。
 * 可獨立用於：驗證單元格文字（toHaveText）、檢查 disabled 狀態等。
 * 舊 getTableCell（panel + colId + rowIndex 簽名）由「getRowByIndex → getCell」替代
 * （六層定位模型：先取得資料行，再於行內定位單元格）。
 *
 * vxe-table 的 cell 使用 data-colid 定位。
 * colIdMap 必須包含 colId，否則直接 throw。
 */
export function getCell(options: GetCellOptions): Locator {
  const { row, colId, colIdMap } = options;
  const dataColid = colIdMap[colId];
  if (!dataColid) {
    throw new Error(
      `[getCell] colIdMap 中找不到 columnId="${colId}" 的 data-colid 映射。` +
      `colIdMap keys: [${Object.keys(colIdMap).join(', ')}]`
    );
  }
  return row.locator(`[data-colid="${cssString(dataColid)}"]`);
}

// ============================================================================
// 表格行輔助（行內按鈕 / 勾選）
// ============================================================================

/**
 * 表格內: 定位行內組件（動態 id「靜態前綴$$row.id」拼接，前綴匹配）。
 *
 * 行內按鈕的 id 在 DOM 上為「靜態前綴 + $$ + row.id」拼接；JSON 中僅存靜態前綴。
 * 精確匹配 [id="前綴"] 必然失配，一律以前綴匹配 [id^="前綴$$"] 定位。
 * 適用於：操作列行內按鈕（修改 / 刪除 / 查看等）、RowManualEditBtn 的 save/cancel 等。
 * 完整鏈路：L4 Row → L5 RowComponent。
 */
export function getRowComponent(options: GetRowComponentOptions): Locator {
  const { row, refPrefix } = options;
  return row.locator(`[id^="${cssString(`${refPrefix}$$`)}"]`);
}

/**
 * 表格內: 定位行內勾選 checkbox。
 *
 * 以資料行（getRowByIndex / getRow 輸出）為範圍收斂定位，避免頁面上其他 checkbox
 * （如過濾面板、其他表格）造成誤選。與 button-handlers 的 batchAction
 * （接收 checkbox Locator）配合完成批量操作。
 *
 * @param row  資料行 Locator（getRowByIndex / getRow 輸出）
 * @returns    行內勾選 checkbox Locator
 */
export function getRowCheckbox(row: Locator): Locator {
  // vxe-table 的 checkbox 為 .vxe-cell--checkbox / .vxe-checkbox span（非 input[type=checkbox]）
  return row.locator('input[type="checkbox"], .vxe-cell--checkbox, .vxe-checkbox');
}

// ============================================================================
// collection-composite（宮格）容器與成員項定位（同步鏈建構，不含等待）
// ============================================================================

/**
 * L3-容器: 定位 collection-composite（宮格）根節點。
 *
 * 容器 id 為模型 collection-composite 節點 id（如 panel_ybKCCdEk94EeX），常由後端取數
 * 動態掛載——本函數只建 Locator 不含等待；判別掛載與否須先 waitFor（見 fillCollectionItem）。
 * 設計依據：skills/docs/collection-composite-填寫支持改造計劃.md §3.2.1。
 */
export function getCollectionComposite(options: GetCollectionCompositeOptions): Locator {
  const { parentLocator, compositeRef } = options;
  return parentLocator.locator(`[id="${cssString(compositeRef)}"]`);
}

/**
 * L4-項: 枚舉 collection-composite 的成員項（每項一個行級 el-form）。
 *
 * toto 約定（TotoCollectionComposite.ensureFormRef）：行 form 的 id = `<rowId>-Form`，
 * rowId 對新建行為客戶端 uuid 不可作定位依據，故以 id 後綴 `-Form` 枚舉
 * （屬 id 屬性匹配，同 getRowComponent 的 `[id^="前綴$$"]` 先例，合規定位鐵律；
 * 約定登記於 skills/docs/page-object-locator-rules.md）。
 * 文檔序 = 資料序（rowsArray 按 data 順序 chunk，columns>1 亦成立）。
 */
export function getCollectionItems(options: GetCollectionItemsOptions): Locator {
  return options.composite.locator(COLLECTION_ITEM_FORM_SELECTOR);
}

/**
 * L3'-成員面板: 在項 scope 內定位成員 form-panel。
 *
 * N 個項 = N 個同 id 的成員面板 → 必須先收斂到項（getCollectionItems.nth）再找面板，
 * 順序不可反；項 scope 內應恰 1 個，由 validateLocator 把關。
 */
export function getCollectionItemPanel(options: GetCollectionItemPanelOptions): Locator {
  return options.item.locator(`[id="${cssString(options.memberPanelRef)}"]`);
}

// ============================================================================
// 異步 Checked 版本（每層定位後驗證 + log 錯誤）
// ============================================================================
//
// 設計原則：
// 1. 每個 Checked 函數 = 對應同步函數 + validateLocator 驗證
// 2. parentLocator 參數用於收集上層 DOM 快照（診斷用）
// 3. 異常時 validateLocator 自動 flush，調用方無需手動 flush
// 4. 返回值與同步版本一致（Locator），不改變鏈式調用方式

/**
 * L2 Checked: 定位到 DOM 頁面根 + 驗證。
 */
export async function getDomPageChecked(options: GetDomPageCheckedOptions): Promise<Locator> {
  const { page, pageId } = options;
  const locator = getDomPage({ page, pageId });
  await validateLocator({ locator, level: 'L2:DomPage', selector: `[id="${cssString(pageId)}"]` });
  return locator;
}

/**
 * L3 Checked: 定位到面板 + 驗證。
 */
export async function getPanelChecked(options: GetPanelCheckedOptions): Promise<Locator> {
  const { domPage, panelRef, parentLocator } = options;
  const locator = getPanel({ domPage, panelRef });
  await validateLocator({ locator, level: 'L3:Panel', selector: `[id="${cssString(panelRef)}"]`, parentLocator });
  return locator;
}

/**
 * L4 Checked: 定位到表單項容器 + 驗證。
 */
export async function getFormItemChecked(options: GetFormItemCheckedOptions): Promise<Locator> {
  const { panel, fieldRef, parentLocator } = options;
  const locator = getFormItem({ panel, fieldRef });
  await validateLocator({
    locator,
    level: 'L4:FormItem',
    selector: `.el-form-item[id="${cssString(formItemIdOf(fieldRef))}"]`,
    parentLocator,
  });
  return locator;
}

/**
 * L4 Checked: 定位資料行（anchor 優先）+ 驗證。
 */
export async function getRowChecked(options: GetRowCheckedOptions): Promise<Locator> {
  const { panel, anchors, colIdMap, parentLocator, anchorMatch } = options;
  const locator = getRow({ panel, anchors, colIdMap, anchorMatch });
  const anchorDesc = anchors.map(a => {
    const dataColid = colIdMap[a.colId];
    return dataColid ? `[data-colid="${cssString(dataColid)}"]=${a.text}` : `[colId="${cssString(a.colId)}"]=${a.text}`;
  }).join(' ∩ ');
  await validateLocator({
    locator,
    level: 'L4:Row',
    selector: `tbody tr filtered by ${anchorDesc}`,
    parentLocator,
  });
  return locator;
}

/**
 * L4 Checked: 定位資料行（依行索引）+ 驗證。
 */
export async function getRowByIndexChecked(options: GetRowByIndexCheckedOptions): Promise<Locator> {
  const { panel, rowIndex, parentLocator } = options;
  const locator = getRowByIndex({ panel, rowIndex });
  await validateLocator({
    locator,
    level: 'L4:RowByIndex',
    selector: `tbody tr:nth(${rowIndex})`,
    parentLocator,
  });
  return locator;
}

/**
 * L5 Checked: 定位組件 + 驗證。
 */
export async function getComponentChecked(options: GetComponentCheckedOptions): Promise<Locator> {
  const { container, componentRef, parentLocator } = options;
  const locator = getComponent({ container, componentRef });
  await validateLocator({
    locator,
    level: 'L5:Component',
    selector: `[id="${cssString(componentRef)}"]`,
    parentLocator,
  });
  return locator;
}

/**
 * L5 Checked: 定位行內單元格 + 驗證。
 *
 * vxe-table 的 cell 使用 data-colid 定位。
 */
export async function getCellChecked(options: GetCellCheckedOptions): Promise<Locator> {
  const { row, colId, colIdMap, parentLocator } = options;
  const locator = getCell({ row, colId, colIdMap });
  const dataColid = colIdMap[colId];
  await validateLocator({
    locator,
    level: 'L5:Cell',
    selector: `[data-colid="${cssString(dataColid)}"]`,
    parentLocator,
  });
  return locator;
}

/**
 * L5 Checked: 定位行內組件（前綴匹配）+ 驗證。
 */
export async function getRowComponentChecked(options: GetRowComponentCheckedOptions): Promise<Locator> {
  const { row, refPrefix, parentLocator } = options;
  const locator = getRowComponent({ row, refPrefix });
  await validateLocator({
    locator,
    level: 'L5:RowComponent',
    selector: `[id^="${cssString(`${refPrefix}$$`)}"]`,
    parentLocator,
    exact: false, // 前綴匹配可能多個，取 first
  });
  return locator;
}

/**
 * L4 Checked: 定位行內勾選 checkbox + 驗證。
 */
export async function getRowCheckboxChecked(options: GetRowCheckboxCheckedOptions): Promise<Locator> {
  const { row, parentLocator } = options;
  const locator = getRowCheckbox(row);
  await validateLocator({
    locator,
    level: 'L4:RowCheckbox',
    selector: 'input[type="checkbox"]',
    parentLocator,
  });
  return locator;
}

// ============================================================================
// 定位鏈驗證工具
// ============================================================================

/**
 * 定位鏈步驟描述（用於 validateLocatorChain）。
 */
export interface LocatorChainStep {
  level: string;          // 層級名稱（如 'L2:DomPage'）
  locator: Locator;       // 該層 Locator
  selector: string;       // CSS selector（用於錯誤訊息）
  parent?: Locator;       // 上層 Locator（用於 HTML 快照）
  exact?: boolean;        // true=恰好 1 個（預設），false=至少 1 個
}

/**
 * 驗證整個定位鏈：逐層檢查元素數量，不符合時 log 錯誤 + 上層 DOM 快照。
 *
 * 用法：
 *   const domPage = getDomPage({ page, pageId });
 *   const panel = getPanel({ domPage, panelRef });
 *   const formItem = getFormItem({ panel, fieldRef });
 *   const component = getComponent({ container: formItem, componentRef });
 *
 *   await validateLocatorChain([
 *     { level: 'L2:DomPage', locator: domPage, selector: `[id="${pageId}"]` },
 *     { level: 'L3:Panel', locator: panel, selector: `[id="${panelRef}"]`, parent: domPage },
 *     { level: 'L4:FormItem', locator: formItem, selector: `.el-form-item:has([id="${fieldRef}"])`, parent: panel },
 *     { level: 'L5:Component', locator: component, selector: `[id="${componentRef}"]`, parent: formItem },
 *   ]);
 *   // 無需手動 flush：validateLocator 在異常時已自動 flush
 */
export async function validateLocatorChain(steps: LocatorChainStep[]): Promise<void> {
  for (const step of steps) {
    await validateLocator({
      locator: step.locator,
      level: step.level,
      selector: step.selector,
      parentLocator: step.parent,
      exact: step.exact ?? true,
    });
  }
}
