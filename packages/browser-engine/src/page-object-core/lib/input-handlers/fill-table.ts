/**
 * 表格填寫（整體）
 */
import { Locator } from '@playwright/test';
import type { TableDef, ComponentHandler } from '../types';
import {
  getComponent,
  getRowByIndexChecked,
  getRowChecked,
  getCellChecked,
  getColumnIdToColIdMapCached,
} from '../locator';
import { validateLocator } from '../locator-diagnostics';
import { fillByType } from './fill-by-type';
import { innermostSelectorOf, FieldHookContext, FieldHooks, resolveFieldHooks } from './fill-form';
import { waitForLocatorState } from '../wait-helpers';
import { loadProjectExtension } from '../extension-loader';
import { pollUntil } from '../../../shared/runtime';

// ============================================================================
// 預設行級鉤子解析（註冊槽 + 消費方擴充 lazy 載入；與 fill-form.resolveFieldHooks 同構）
// ============================================================================

/** 進程級註冊槽（顯式註冊優先於 lazy 載入；測試 / 特殊入口用） */
let defaultRowHooks: RowHooks | undefined;
export function setDefaultRowHooks(hooks: RowHooks | undefined): void {
  defaultRowHooks = hooks;
}

let lazyRowHooks: RowHooks | undefined;
let lazyRowHooksTried = false;

/**
 * 解析本次要用的行級鉤子：
 *   1. 呼叫端顯式傳入的 rowHooks（現行顯式用法，行為不變）
 *   2. setDefaultRowHooks 註冊槽
 *   3. 依 config/project.json dirs.pageObjectExtensions lazy 載入之 custom-hooks.defaultRowHooks
 *      （有檔用檔；缺檔/失敗 → undefined = 原邏輯）
 */
export function resolveRowHooks(rowHooks?: RowHooks): RowHooks | undefined {
  if (rowHooks) return rowHooks;
  if (defaultRowHooks) return defaultRowHooks;
  if (!lazyRowHooksTried) {
    lazyRowHooksTried = true;
    lazyRowHooks = loadProjectExtension<RowHooks>('custom-hooks', 'defaultRowHooks');
  }
  return lazyRowHooks;
}

/**
 * 行級回調上下文：提供「本次處理的那一行」的定位身分，
 * 供外部在一行「全部欄位填完前 / 後」檢查該行狀態（例如行內編輯鈕是否仍處於編輯態、需要點擊保存退出編輯）。
 */
export interface RowHookContext {
  /** 表格 L3 範圍（vxe-table） */
  tablePanel: Locator;
  /** 表格定義（含 columns） */
  table: TableDef;
  /** 該行 L4 Locator */
  row: Locator;
  /** 行索引（fillTable 新增行依索引定位時有值；fillTableRow 處理既有行時無） */
  rowIndex?: number;
}

/**
 * 行級回調集合。
 * - onBeforeRow：該行任一欄位填值前觸發
 * - onAfterRow：該行全部欄位填值完成之後觸發（可用於退出行內編輯態，如點擊 RowManualEditBtn 的保存）
 */
export interface RowHooks {
  onBeforeRow?: (ctx: RowHookContext) => Promise<void> | void;
  onAfterRow?: (ctx: RowHookContext) => Promise<void> | void;
}

/**
 * 行內編輯觸發組態。
 * - trigger：點擊 / 雙擊 / manual / undefined（只讀表不激活）
 * - mode：激活粒度（row 整行 / cell 單格）
 */
export interface TableEditTrigger {
  /** 觸發方式：click / dblclick / default / manual；undefined/null 只讀不激活；default=默認插槽即編輯組件也不激活 */
  trigger?: string;
  /** 激活粒度：row(整行) / cell(單格) / undefined */
  mode?: string;
}

export interface FillTableOptions {
  tablePanel: Locator;
  table: TableDef;
  rows: Array<Record<string, unknown>>;
  account?: string;
  customHandlers?: Record<string, ComponentHandler>;
  hooks?: FieldHooks;
  /** 行級鉤子（每行全部欄位填完後觸發；用於行內編輯態的保存/退出） */
  rowHooks?: RowHooks;
  /** 編輯觸發（填值前自動激活編輯態；缺省 undefined 不激活） */
  editTrigger?: TableEditTrigger;
}

export interface FillTableRowOptions {
  tablePanel: Locator;
  table: TableDef;
  anchors: Array<{ colId: string; text: string }>;
  values: Record<string, unknown>;
  account?: string;
  customHandlers?: Record<string, ComponentHandler>;
  hooks?: FieldHooks;
  /** 行級鉤子（整行填寫前/後觸發） */
  rowHooks?: RowHooks;
  /** 編輯觸發（填值前自動激活編輯態；缺省 undefined 不激活） */
  editTrigger?: TableEditTrigger;
}

// ============================================================================
// A1 守衛：select 類組件提交後渲染校驗（fillTable 多行場景專用）
// ============================================================================

/** select 類組件類型集合（select 及相關聯下拉族 cascader）——提交後渲染守衛的適用範圍 */
const SELECT_LIKE_TYPES = new Set(['select', 'cascader']);

/** 提交後渲染守衛的回現等待上限（毫秒）：競態重渲染通常瞬時完成，短輪詢防誤報 */
const SELECT_RENDER_GUARD_WAIT_MS = 2000;

/**
 * select 類組件提交後渲染校驗（明細多行填充場景，rowIndex > 0）。
 *
 * 背景（2026-09-10 資料補充業務 差異#4，probe v3~v7 定性）：vxe/toto 行編輯態下
 * 填第 2+ 行的 select 時，選項點擊後發生**異步重渲染**，cell 被清空且無任何報錯
 * （值未寫入 row model、停留編輯態）——單行可靠，多行逐行「新增+首行填充」或批量匯入繞行。
 * 本守衛在 fillByType 提交後檢查：cell 既無渲染文字、也取不到任何 input（值被競態清空）時
 * 拋出顯式錯誤，替代「靜默丟值 → 後續提交/斷言才離奇失敗」的排查黑洞。
 *
 * 判準：cell text 非空（view 態已渲染值）或 cell 內存在 input/textarea（編輯態 input 已掛載、
 * 值在 input value/title 中）任一成立即通過；兩者皆空才短輪詢（最多 2s，等異步重渲染回現），
 * 仍空 → 拋錯。
 */
async function assertSelectCellRenderedAfterCommit(params: {
  cell: Locator;
  colLabel: string;
  colRef: string;
  rowIndex: number;
}): Promise<void> {
  const rendered = await pollUntil({
    condition: async () => {
    const cellText = ((await params.cell.textContent().catch(() => '')) ?? '').trim();
      const hasInput = (await params.cell.locator('input, textarea').count()) > 0;
      return Boolean(cellText || hasInput);
    },
    timeoutMs: SELECT_RENDER_GUARD_WAIT_MS,
    intervalMs: 100,
    description: `明細列 ${params.rowIndex + 1} select 回寫`,
  });
  if (rendered) return;
  throw new Error(
    `明細第 ${params.rowIndex + 1} 行 ${params.colLabel || params.colRef}（ref: ${params.colRef}）的 select 組件未渲染` +
    `（已知 vxe/toto 行編輯態異步重渲染競態，見 資料補充業務 差異#4）` +
    `——建議單行填充或逐行「新增+首行填充」`,
  );
}

/**
 * 冪等激活行內編輯態：填值前確保該格的輸入組件已就緒。
 * - editTrigger 為 undefined / null / 'default' / 'manual' 時早退不激活（manual 交由業務層處理）。
 * - 若 cell 內已存在 input/textarea（已編輯態），直接跳過，避免重複點擊。
 * - 激活後等待輸入組件掛載（attached）；等待失敗不拋錯（靠後續 fillByType 的定位機制兜底），保持冪等。
 *
 * @returns true = 本次發起了激活點擊；false = 未發起（早退 / 已編輯態 / 手動模式）
 */
async function ensureCellEditable(params: {
  row: Locator;
  cell: Locator;
  editTrigger: TableEditTrigger | undefined;
}): Promise<boolean> {
  const t = params.editTrigger;
  if (!t || t.trigger == null || t.trigger === 'default' || t.trigger === 'manual') return false;
  const canEdit = params.cell.locator('input, textarea').first();
  // vxe/RowManualEditBtn 激活編輯態後 input 異步掛載，立即 count 可能為 0 → 假激活。
  // 先短等（2s）再 count，避免「編輯態已激活但 input 未渲染」的競態（2026-09-17 出生明細項/結婚明細項實證）。
  await canEdit.waitFor({ state: 'attached', timeout: 2_000 }).catch(() => {});
  if ((await canEdit.count()) > 0) return false; // 已編輯態 → 冪等跳過
  if (t.mode === 'row') {
    // vxe 行編輯態冪等：行內任一格已有 input/textarea → 該行已激活，重複點擊會「切換」關閉編輯態，必須跳過。
    //（跨 fillTable 調用間 activatedRows 去重失效——每次調用新建 Set，此檢查補足跨調用冪等）
    const rowCanEdit = params.row.locator('input, textarea').first();
    await rowCanEdit.waitFor({ state: 'attached', timeout: 2_000 }).catch(() => {});
    if ((await rowCanEdit.count()) > 0) return false;
    // 激活目標 = 該行第一個可編輯列 td（vxe 官方標記 td.col--edit）。
    // 實測（2026-09 前置單調整取證）：點整行 tr 中心常落在只讀列（無 col--edit），不會觸發 vxe 行編輯激活；
    // 點編輯列 td 才會激活整行編輯（新增行插入時若表內已有編輯行，toto/vxe autoClear 清全表編輯態、新行不自動激活）。
    const editTd = params.row.locator('td.col--edit').first();
    const target = (await editTd.count()) > 0 ? editTd : params.row;
    if (t.trigger === 'dblclick') {
      await target.dblclick();
    } else {
      await target.click();
    }
    await params.cell.locator('input, textarea').first().waitFor({ state: 'attached', timeout: 10_000 }).catch(() => {});
    return true;
  }
  if (t.trigger === 'dblclick') {
    await params.cell.dblclick();
  } else {
    await params.cell.click();
  }
  await params.cell.locator('input, textarea').first().waitFor({ state: 'attached', timeout: 10_000 }).catch(() => {});
  return true;
}

/**
 * 解析表格面板的「真實 DOM 範圍」。
 *
 * toto vxe 表格的渲染結構與模型不一致：
 * - 模型 table 節點 id（如 panel_mu4ZcpnAqpWBK）不存在於 DOM；
 * - DOM 實際為「工具列（id=panel_xxxTopBar，含新增/刪除按鈕）+ 表格本體（vxe-table，無 id）」，
 *   兩者同屬一個 `.form-list.table` 容器。
 *
 * 解析策略：
 * 1. 嘗試 xpath（ancestor 軸）找到 vxe-table
 * 2. 如果失敗，嘗試 CSS 選擇器（從 TopBar 向上找 .form-list.table，再向下找 .vxe-table）
 * 3. 如果都失敗，返回原 locator 兜底
 *
 * @param tablePanel  PO 傳入的表格面板 Locator（可能 count=0）
 * @returns           真實 vxe-table Locator（解析失敗時回傳原 tablePanel 兜底）
 */
async function resolveTablePanel(tablePanel: Locator): Promise<Locator> {
  // ⚠️ 先 waitFor 確認原 panel 是否（遲早）真實存在：表格可能延遲載入 / 顯示隱藏切換中，
  //    不能立即 count()===0 就跳進解析鏈（可能誤中頁面其他表格）。確認失敗才走解析鏈。
  if (await waitForLocatorState({ locator: tablePanel, state: 'attached', timeoutMs: 5000 })) return tablePanel;

  const desc = tablePanel.toString();
  const m = desc.match(/panel_([A-Za-z0-9]+)/);
  if (!m) return tablePanel; // 無法解析 ref，兜底

  const panelRef = `panel_${m[1]}`;
  const page = tablePanel.page();

  // 策略 1：xpath（ancestor 軸）
  const xpath =
    `xpath=//div[@id='${panelRef}TopBar']/ancestor::div[contains(@class,'form-list')][1]` +
    `//div[contains(@class,'vxe-table')][1]`;
  const vxeByXpath = page.locator(xpath);
  const xpathCount = await vxeByXpath.count();
  if (xpathCount > 0) {
    return vxeByXpath;
  }

  // 策略 2：CSS 選擇器（從 TopBar 向上找 .form-list.table，再向下找 .vxe-table）
  const topBar = page.locator(`[id="${panelRef}TopBar"]`);
  if ((await topBar.count()) > 0) {
    // 從 TopBar 向上找最近的 .form-list.table 容器
    const formListTable = topBar.locator('xpath=ancestor::div[contains(@class,"form-list") and contains(@class,"table")][1]');
    if ((await formListTable.count()) > 0) {
      // 在容器內找 .vxe-table
      const vxeByCss = formListTable.locator('.vxe-table').first();
      const cssCount = await vxeByCss.count();
      if (cssCount > 0) {
        return vxeByCss;
      }
    }
  }

  // 策略 3：直接在頁面範圍內找 .vxe-table（最後兜底）
  const vxeDirect = page.locator('.vxe-table').first();
  const directCount = await vxeDirect.count();
  if (directCount > 0) {
    return vxeDirect;
  }

  return tablePanel;
}

/**
 * 填寫整個表格（一個列表一個方法）。
 *
 * 僅適用於「本用例新增的行」（先點新增行按鈕再逐行逐列填值），以索引兜底定位行。
 * 六層定位（L4 資料行 → L5 單元格 → L6 輸入組件）：
 *   getRowByIndex({ panel, rowIndex }) → getCell({ row, colId, colIdMap }) → getComponent({ container: cell, componentRef }) → fillByType。
 * 既有行（回選 / 默認帶出）的填寫 / 編輯改走 fillTableRow + getRow（anchor 優先）。
 *
 * vxe-table 的 cell 沒有 id，使用 data-colid 定位。
 * 運行時通過 Vue API 獲取 columnId → data-colid 映射。
 *
 * @param tablePanel  L3 輸出的表格面板 Locator
 * @param table       pageModel 的 table 定義
 * @param rows        資料集行陣列（每行為 { ref/columnLabel: value }）
 * @param options     額外選項
 */
export async function fillTable(options: FillTableOptions): Promise<void> {
  let { tablePanel, table, rows, account, customHandlers, hooks, rowHooks } = options;
  rowHooks = resolveRowHooks(rowHooks); // 全局默認行級鉤子（顯式傳入優先；custom-hooks.defaultRowHooks lazy 載入）
  // Locator 錯誤定位機制：L3 前置驗證（panel 本身缺失時自動 flush 快照）
  await validateLocator({ locator: tablePanel, level: 'L3:TablePanel', selector: innermostSelectorOf(tablePanel), parentLocator: tablePanel });
  // toto vxe 結構：模型 panel id 不存在時，解析到真實 vxe-table 範圍
  tablePanel = await resolveTablePanel(tablePanel);

  // 運行時獲取 columnId → data-colid 映射（vxe-table cell 定位用）
  const colIdMap = await getColumnIdToColIdMapCached(tablePanel);

  // row 模式：記錄已激活過的行，避免只讀展示列重複點擊 + 每次吞 10s waitFor（cell 模式不參與）
  const activatedRows = new Set<number>();

  for (let i = 0; i < rows.length; i++) {
    // 新增行（如有 addButtonRef，檢查表格是否為空；空表第一行也要點新增）
    if (table.addButtonRef) {
      const existingRows = await tablePanel.locator('tbody tr').count();
      if (i > 0 || existingRows === 0) {
        await getComponent({ container: tablePanel, componentRef: table.addButtonRef }).click();
        await tablePanel.locator('tbody tr').nth(i).waitFor({ state: 'attached', timeout: 15_000 });
      }
    }

    // 等待該行渲染
    if (i === 0) {
      await tablePanel.locator('tbody tr').nth(i).waitFor({ state: 'attached', timeout: 15_000 });
    }

    // 行只需定位一次（依索引），逐列僅定位 cell（六層定位 L4 → L5）
    const row = await getRowByIndexChecked({ panel: tablePanel, rowIndex: i, parentLocator: tablePanel });

    // 行級鉤子：該行任一欄位填值前
    const rowCtx: RowHookContext = { tablePanel, table, row, rowIndex: i };
    await rowHooks?.onBeforeRow?.(rowCtx);

    // 逐列填值
    for (const col of table.columns) {
      const value = rows[i][col.ref] ?? rows[i][col.label] ?? rows[i][col.propertyPath ?? ''] ?? '';
      if (value === '' || value == null) continue;

      // 帳號變數替換
      let resolvedValue = String(value);
      if (resolvedValue === '${account}' && account) {
        resolvedValue = account;
      }

      const cell = await getCellChecked({ row, colId: col.id, colIdMap, parentLocator: row });
      // row 模式：該行已激活過則跳過（只讀展示列不重複點擊）；cell 模式逐格獨立激活，不做行去重
      if (!(options.editTrigger?.mode === 'row' && activatedRows.has(i))) {
        const didActivate = await ensureCellEditable({ row, cell, editTrigger: options.editTrigger });
        if (options.editTrigger?.mode === 'row' && didActivate) activatedRows.add(i);
      }
      const component = getComponent({ container: cell, componentRef: col.id });
      const ctx: FieldHookContext = {
        fieldRef: col.id, fieldLabel: col.label,
        propertyPath: col.propertyPath, componentType: col.componentType,
        customComponentName: col.customComponentName,
        value: resolvedValue, rowIndex: i, container: cell,
      };
      const activeHooks = resolveFieldHooks(hooks);
      // onBeforeField 回傳 false → 已由鉤子自行完成填寫，跳過原填寫邏輯
      if ((await activeHooks?.onBeforeField?.(ctx)) === false) {
        await activeHooks?.onAfterField?.(ctx);
        continue;
      }
      await fillByType({ locator: component, value: ctx.value, componentType: col.componentType, componentName: col.customComponentName, customHandlers, source: 'tableCell' });
      // A1 守衛：select 類組件提交後渲染校驗（僅第 2+ 行；首行無此競態，見 差異#4）
      if (i > 0 && SELECT_LIKE_TYPES.has(col.componentType)) {
        await assertSelectCellRenderedAfterCommit({ cell, colLabel: col.label, colRef: col.id, rowIndex: i });
      }
      await activeHooks?.onAfterField?.(ctx);
    }

    // 行級鉤子：該行全部欄位填值完成之後（用於退出行內編輯態）
    await rowHooks?.onAfterRow?.(rowCtx);
  }
}

/**
 * 填寫表格中某既有行（anchor 優先定位）。
 *
 * 適用於：回選 / 默認帶出 / 編輯既有記錄（B 類行來源）——記錄已存在於列表中，
 * 以業務資料 anchor（getRow 單列 / 複數列交集）唯一定位該行後，逐列填值。
 * 六層定位：getRow({ panel, anchors, colIdMap })（L4）→ getCell({ row, colId, colIdMap })（L5）→ getComponent({ container: cell, componentRef })（L6）。
 *
 * vxe-table 的 cell 沒有 id，使用 data-colid 定位。
 * 運行時通過 Vue API 獲取 columnId → data-colid 映射。
 *
 * @param tablePanel  L3 輸出的表格面板 Locator
 * @param table       pageModel 的 table 定義
 * @param anchors     anchor 條件（[{ colId, text }]，與 getRow 相同語義）
 * @param values      資料集（ref → value，僅填提供的欄位）
 * @param options     額外選項
 */
export async function fillTableRow(options: FillTableRowOptions): Promise<void> {
  let { tablePanel, table, anchors, values, account, customHandlers, hooks, rowHooks } = options;
  rowHooks = resolveRowHooks(rowHooks); // 全局默認行級鉤子（顯式傳入優先；custom-hooks.defaultRowHooks lazy 載入）
  // Locator 錯誤定位機制：L3 前置驗證（panel 本身缺失時自動 flush 快照）
  await validateLocator({ locator: tablePanel, level: 'L3:TablePanel', selector: innermostSelectorOf(tablePanel), parentLocator: tablePanel });
  // toto vxe 結構：模型 panel id 不存在時，解析到真實 vxe-table 範圍
  tablePanel = await resolveTablePanel(tablePanel);

  // 運行時獲取 columnId → data-colid 映射（vxe-table cell 定位用）
  const colIdMap = await getColumnIdToColIdMapCached(tablePanel);

  // 六層定位：L4 資料行（anchor 優先）
  // Checked 版本：每層定位後驗證元素數量，失敗時自動 flush DOM 快照
  const row = await getRowChecked({ panel: tablePanel, anchors, colIdMap, parentLocator: tablePanel });

  // 行級鉤子：整行填值前
  const rowCtx: RowHookContext = { tablePanel, table, row };
  await rowHooks?.onBeforeRow?.(rowCtx);

  // 單行去重：row 模式下只激活一次（單一既有行，bool 即可）；cell 模式逐格獨立激活，此處去重對單格影響小
  let activatedRow = false;

  // 逐列填值
  for (const col of table.columns) {
    const value = values[col.ref] ?? values[col.label] ?? values[col.propertyPath ?? ''] ?? '';
    if (value === '' || value == null) continue;

    // 帳號變數替換
    let resolvedValue = String(value);
    if (resolvedValue === '${account}' && account) {
      resolvedValue = account;
    }

    const cell = await getCellChecked({ row, colId: col.id, colIdMap, parentLocator: row });
    if (!activatedRow) {
      const didActivate = await ensureCellEditable({ row, cell, editTrigger: options.editTrigger });
      if (didActivate) activatedRow = true;
    }
    const component = getComponent({ container: cell, componentRef: col.id });
    const ctx: FieldHookContext = {
      fieldRef: col.id, fieldLabel: col.label,
      propertyPath: col.propertyPath, componentType: col.componentType,
      customComponentName: col.customComponentName,
      value: resolvedValue, container: cell,
    };
    const activeHooks = resolveFieldHooks(hooks);
    // onBeforeField 回傳 false → 已由鉤子自行完成填寫，跳過原填寫邏輯
    if ((await activeHooks?.onBeforeField?.(ctx)) === false) {
      await activeHooks?.onAfterField?.(ctx);
      continue;
    }
    await fillByType({ locator: component, value: ctx.value, componentType: col.componentType, componentName: col.customComponentName, customHandlers, source: 'tableCell' });
    await activeHooks?.onAfterField?.(ctx);
  }

  // 行級鉤子：整行填值完成之後（用於退出行內編輯態）
  await rowHooks?.onAfterRow?.(rowCtx);
}
