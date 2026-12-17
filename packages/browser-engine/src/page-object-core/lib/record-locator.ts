/**
 * 業務記錄定位純函數庫
 *
 * 職責：在列表頁中搜尋、定位、選取特定業務記錄。
 * 使用場景：
 *   1. 單筆編輯：searchByBizNo → 點擊行進入處理頁 → 操作
 *   2. 批量操作：searchByBizNo → selectTableRow 勾選 → batchAction（在 button-handlers）
 *   3. 後續節點：前一 phase 的 resolveBizNo 從引導頁列表 API 響應按 id 匹配提取 bizNo → 本 phase 用 searchByBizNo 定位
 *
 * 強制規則：
 *   - 禁止在列表中按固定行索引（nth）隨機點擊，必須先搜尋定位目標記錄
 *   - 批量操作也必須先搜尋過濾出目標記錄，再勾選（避免誤選其他案例的資料）
 *   - 勾選 checkbox 一律以「資料行」為範圍收斂（getTableRow → getRowCheckbox），
 *     禁止全頁範圍的 input[type=checkbox] 索引定位（會誤選其他面板/表格的 checkbox）
 *
 * 規範依據：page-object-refactoring-plan.md §1.4.2（批次 1.4）
 * 四大鐵律-定位鐵律：列表頁搜尋框無統一 data-ref，僅允許用 placeholder 模糊匹配；禁止 XPath / nth 隨機點擊。
 * 四大鐵律-等待鐵律：等待列表刷新一律用 waitForResponse + waitLoadingGone，禁止 waitForTimeout。
 *
 * Options Object 模式：所有多參數函數統一採用單一 options 物件參數，
 * 介面命名為 `<FunctionName>Options`，函數內部以解構賦值搭配預設值。
 */
import { Page, Locator } from '@playwright/test';
import { waitLoadingGone } from './wait-helpers';
import { waitForPageResponseSafe } from './response-hub';
import {
  getDomPage,
  getPanelChecked,
  getRowByIndexChecked,
  getRowChecked,
  getRowCheckbox,
  getColumnIdToColIdMapCached,
} from './locator';

/** 列表搜尋 API 的預設 URL 匹配子串（用於 waitForResponse，可透過 options.apiPattern 覆寫） */
const DEFAULT_LIST_API_PATTERN = '/api/';

/** 等待列表 API 響應的預設超時（毫秒） */
const DEFAULT_TIMEOUT = 15000;

/** searchByBizNo 參數物件 */
export interface SearchByBizNoOptions {
  page: Page;
  bizNo: string;
  apiPattern?: string;
  timeout?: number;
}

/** searchGuide 參數物件 */
export interface SearchGuideOptions {
  page: Page;
  searchField: string;
  searchValue: string;
  apiPattern?: string;
  timeout?: number;
}

/** selectTableRow 參數物件 */
export interface SelectTableRowOptions {
  tablePanel: Locator;
  rowIndex?: number;
}

/** locateRecord 參數物件 */
export interface LocateRecordOptions {
  page: Page;
  tablePanel: Locator;
  searchField: string;
  searchValue: string;
  apiPattern?: string;
  timeout?: number;
  rowIndex?: number;
}

/**
 * 依業務單號搜尋列表。
 *
 * 在搜尋框輸入業務申請單號，點擊搜索圖標，等待列表 API 響應並載入完成。
 * 適用於：前一 phase 的 resolveBizNo 從引導頁列表 API 響應按 id 匹配提取 bizNo 後，本 phase 用 bizNo 定位記錄。
 *
 * @param options.page            Playwright Page
 * @param options.bizNo           業務申請單號
 * @param options.apiPattern      列表 API 響應 URL 匹配子串（預設 '/api/'）
 * @param options.timeout         等待列表響應的超時毫秒（預設 15000）
 */
export async function searchByBizNo({
  page,
  bizNo,
  ...options
}: SearchByBizNoOptions): Promise<void> {
  await searchGuide({ page, searchField: '業務申請單號', searchValue: bizNo, ...options });
}

/**
 * 通用搜尋引導頁（placeholder 模糊匹配）。
 *
 * 適用於任何列表頁的搜尋框：輸入搜尋值 → 點擊搜索 → 等待列表刷新完成。
 * 若列表頁搜尋框已有統一 id，建議由調用方改用四層定位（getComponent）精確定位後，
 * 再配合本函數的輸入 + 等待邏輯；本函數定位失敗時會如實拋錯，禁止自行改為模糊規則。
 *
 * @param options.page            Playwright Page
 * @param options.searchField     搜尋框 placeholder 關鍵字（如「姓名」「帳號」「業務申請單號」）
 * @param options.searchValue     搜尋值
 * @param options.apiPattern      列表 API 響應 URL 匹配子串（預設 '/api/'）
 * @param options.timeout         等待列表響應的超時毫秒（預設 15000）
 */
export async function searchGuide({
  page,
  searchField,
  searchValue,
  apiPattern = DEFAULT_LIST_API_PATTERN,
  timeout = DEFAULT_TIMEOUT,
}: SearchGuideOptions): Promise<void> {

  await page.locator(`input[placeholder*="${searchField}"]`).fill(searchValue);

  // 統一透過 response-hub 等待（有 hub 為緩衝+訂閱雙模式；無 hub 回退原 waitForResponse）。
  // API pattern 僅為加速手段：若未命中（端點多樣）不阻斷，最終以
  // 【等待鐵律】的 waitLoadingGone 確保畫面穩定，不吞掉後續業務斷言的失敗。
  const responsePromise = waitForPageResponseSafe({
    page,
    urlPattern: apiPattern,
    timeoutMs: timeout,
    only2xx: true,
  });

  await page.locator('.el-icon-search').click();
  await responsePromise;

  // 列表刷新後等待 loading 消失，確保畫面穩定
  await waitLoadingGone({ page });
}

/**
 * 勾選表格資料行的 checkbox（行範圍收斂定位）。
 *
 * **必須在 searchByBizNo / searchGuide 搜尋過濾出目標記錄後使用**，
 * 並先以四層定位取得表格面板（getDomPage → getPanel）後傳入。
 * checkbox 以「資料行」為範圍收斂，避免頁面上其他 checkbox
 * （過濾面板 / 其他表格）造成誤選。與 batchAction（button-handlers）配合完成批量操作。
 *
 * @param options.tablePanel  L3 輸出的表格面板 Locator
 * @param options.rowIndex    行索引（0-based，預設 0 = 搜尋過濾後的第一行）
 *
 * 規範依據：四大鐵律-定位鐵律（禁止全頁 input[type=checkbox] 索引定位）
 */
export async function selectTableRow({
  tablePanel,
  rowIndex = 0,
}: SelectTableRowOptions): Promise<void> {
  // Checked 定位：失敗時自動 flush DOM 快照
  const row = await getRowByIndexChecked({ panel: tablePanel, rowIndex, parentLocator: tablePanel });
  // 用 click 兼容 vxe-table（.vxe-checkbox span）與原生 input[type=checkbox]
  await getRowCheckbox(row).click();
}

/**
 * 組合函數：搜尋 + 定位 + 返回目標記錄行。
 *
 * 適用於需要「找到記錄後做多步操作」的場景（如點擊行進入處理頁、對某列讀值）。
 * 表格面板須由調用方以四層定位（getDomPage → getPanel）取得後傳入，
 * 以面板為範圍收斂返回該面板內的行，避免頁面含多個表格時誤定位其他表格。
 *
 * @param options.page            Playwright Page
 * @param options.tablePanel      L3 輸出的表格面板 Locator
 * @param options.searchField     搜尋欄位 placeholder 關鍵字
 * @param options.searchValue     搜尋值
 * @param options.apiPattern      列表 API 響應 URL 匹配子串（預設 '/api/'）
 * @param options.timeout         等待列表響應的超時毫秒（預設 15000）
 * @param options.rowIndex        返回的資料行索引（預設 0 = 搜尋過濾後的第一行）
 * @returns                       目標行 Locator（用於後續 getRowCheckbox / click / fill 等操作）
 *
 * 規範依據：四大鐵律-定位鐵律（禁止全頁 table tbody tr 索引定位）
 */
export async function locateRecord({
  page,
  tablePanel,
  searchField,
  searchValue,
  rowIndex = 0,
  ...options
}: LocateRecordOptions): Promise<Locator> {
  await searchGuide({ page, searchField, searchValue, ...options });
  // Locator 錯誤定位機制：Checked 定位（失敗時自動 flush 快照）
  const row = await getRowByIndexChecked({ panel: tablePanel, rowIndex, parentLocator: tablePanel });
  return row;
}

// ============================================================================
// 依 anchors 精確勾選（不搜索、不刷新列表）
// ============================================================================

/** selectRowByBizNo 參數物件 */
export interface SelectRowByBizNoOptions {
  page: Page;
  /** wujie 頁面 ID */
  pageId: string;
  /** 表格面板 ref（如 TABLE_REFS.PanelI0LFwltr2V3So） */
  panelRef: string;
  /** 定位錨點（如 [{ colId: 'orderId', text: 'DEMO-001' }]） */
  anchors: Array<{ colId: string; text: string }>;
}

/**
 * 依 anchors 精確勾選列表中的一行（不搜索、不刷新列表）。
 *
 * 與 selectTableRow（按 rowIndex）和 searchByBizNo（搜尋框觸發刷新）不同：
 * 本函數直接以 anchors 在當前列表中定位資料行，避免搜索刷新誤選他人單據。
 * 適用於：多線程並跑時精確勾選自己的單據。
 *
 * @param options.page       Playwright Page
 * @param options.pageId     wujie 頁面 ID
 * @param options.panelRef   表格面板 ref（如 TABLE_REFS.PanelI0LFwltr2V3So）
 * @param options.anchors    定位錨點（如 [{ colId: 'orderId', text: 'DEMO-001' }]）
 */
export async function selectRowByBizNo({
  page,
  pageId,
  panelRef,
  anchors,
}: SelectRowByBizNoOptions): Promise<void> {
  const domPage = getDomPage({ page, pageId });
  const panel = await getPanelChecked({ domPage, panelRef, parentLocator: domPage });
  const colIdMap = await getColumnIdToColIdMapCached(panel);
  const row = await getRowChecked({ panel, anchors, colIdMap, parentLocator: panel });
  await getRowCheckbox(row).click();
}
