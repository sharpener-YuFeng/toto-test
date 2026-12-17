/**
 * 驗證邏輯：verifyPageModel
 *
 * 驗證頁面上的 DOM 元素是否與 pageModel 定義一致。
 * 使用四層定位（getDomPage → 面板 [id] → 節點 [id]）逐一檢查；
 * 定位值以節點 `id` 欄位為權威（2026-09-08 修正：ref 多為 propertyPath，以 ref 查必失配）。
 *
 * 規範依據：page-object-refactoring-plan.md §3.4 + 從 standards.ts 遷移
 * 四大鐵律-定位鐵律：僅使用 data-page-id / [id] 定位，禁止 XPath/Class/nth-child。
 * 四大鐵律-斷言鐵律：偏差記錄包含明確的 expected/actual 資訊。
 *
 * Options Object：多參數函式統一使用單一 options 物件，
 * 介面命名規則 `<FunctionName>Options`。
 */
import { Page, Locator } from '@playwright/test';
import { getDomPage } from './locator';
import type { TreeNode, Deviation, TotoRuleMessagesResult, RuleMessage } from './types';

export interface VerifyPageModelOptions {
  /** Playwright Page 實例 */
  page: Page;
  /** 樹形 pageModel（根節點，含 id + children） */
  tree: TreeNode;
}

/**
 * 驗證頁面 DOM 與樹形 pageModel 的一致性（一個頁面驗證整棵樹）。
 *
 * 遞迴遍歷樹形 pageModel（models/page/*.json 的 pageModel/children 節點），
 * 逐一用 [id] 檢查面板 / 欄位 / 按鈕是否存在於 DOM 中，返回偏差陣列。
 *
 * 與生成的 Page Object fill 方法同源（同一份樹形 JSON），驗證的面板/欄位/按鈕
 * 與操作目標一致。
 *
 * 規範依據：page-object-refactoring-plan.md §3.4 + V2 決策 D
 * 四大鐵律-定位鐵律：僅使用 data-page-id / [id] 定位，禁止 XPath/Class/nth-child。
 * 四大鐵律-斷言鐵律：偏差記錄包含明確的 expected/actual 資訊。
 *
 * @param options  單一選項物件，包含 page 與 tree
 * @returns        偏差陣列（空陣列表示全部通過）
 */
export async function verifyPageModel(
  options: VerifyPageModelOptions,
): Promise<Deviation[]> {
  const { page, tree } = options;
  const deviations: Deviation[] = [];
  if (!tree || !tree.id) return deviations;
  const domPage = getDomPage({ page, pageId: tree.id });

  // 驗證 DOM 頁面根是否存在
  if (await domPage.count() === 0) {
    deviations.push({
      element: `DOM 頁面根 [data-page-id="${tree.id}"]`,
      kind: 'missing',
      severity: 'error',
      expected: tree.id,
      actual: 'DOM 頁面根不存在',
    });
    return deviations;
  }

  await verifyNode(domPage, tree, deviations);
  return deviations;
}

/**
 * 遞迴驗證單個節點及其子樹。
 * - 面板/容器節點（有 children 且有定位值）→ 定位到面板，深入子節點
 * - 葉子節點（有定位值但無 children）→ 檢查 [id] 存在
 *
 * 定位值選擇（2026-09-08 20107 探索實證，id/ref 語義）：
 * pageModel JSON 的 `id` 欄位＝真實 DOM id；`ref` 多為 propertyPath 或綁定路徑。
 * 實證分佈（10 頁面全節點統計）：input/base-tree/date/select/custom/wf-task-event/radio 等
 * 葉節點 id≠ref（ref 為 propertyPath，以 ref 查 [id] 必然失配）；table 容器 id=panel_<id>（
 * panel_ 前綴＋大小寫），ref=綁定路徑或裸 id；按鈕/面板 id===ref（兩者等價）。
 * 因此統一以「id 優先」解析定位值；table 容器補 panel_ 前綴；divider/dynamic/radio
 * （dynamic 卡片內嵌，DOM 無對應 id 元素）跳過。
 *
 * @param parent     父級 Locator（DOM 頁面根 或 父面板）
 * @param node       當前節點
 * @param deviations 偏差收集陣列
 */
/** 無 DOM id 的節點類型（2026-09-08 20107 探索實證）：divider 純樣式分隔；dynamic/radio 為
 *  dynamic 卡片容器與內嵌 radio（以卡片文本渲染，無獨立 [id] 元素）——驗證跳過。 */
const NO_DOM_ID_COMPONENT_TYPES = new Set(['divider', 'dynamic', 'radio']);

/**
 * 無 DOM id 的 `inputState` 值——這些欄位**不渲染帶 id 的輸入組件**，驗證須跳過。
 *
 * 2026-09-29 coin 探索實證（三頁 6 個欄位，源碼＋DOM 雙證）：
 *
 * | inputState   | 渲染方式                                                        | 實證 |
 * |--------------|-----------------------------------------------------------------|------|
 * | `view`       | 唯讀顯示：`<span class="form-item-view-only">{{值}}</span>`（**無 id**） | `WarehouseMgmtDetails.vue:66-68`（倉庫代碼 `sqFWBAWJxaZJo`，`[id]` count=0）；`MaintainCoinInfoDetails` 等 807 個欄位 |
 * | `read_only`  | 同 `view`（唯讀顯示，非輸入組件）                                | 樣本全落於「查閱/查詢」類頁面（如 紙幣歷史流通查閱明細頁、紀念幣庫存查詢） |
 * | `hidden`     | 條件/佈局隱藏，**完全不渲染**                                    | `FinishedProductEditPage` 的 紀念鈔類別／物品編號／發行年份 三個 `[id]` 皆 count=0 |
 *
 * 規模：全 `models/page` 統計 `default` 2813／**`view` 807／`hidden` 228／`read_only` 80**
 * ⇒ 若不跳過，**約 1115 個欄位（28%）會被誤報為 missing**。
 *
 * ⚠️ 跳過的僅是「存在性」校驗；這些欄位的**值斷言**仍由 spec 以對應方式（讀 span 文本 / DB 複查）負責。
 */
const NO_DOM_ID_INPUT_STATES = new Set(['view', 'read_only', 'hidden']);

/** 節點的 DOM 定位值：統一以 node.id 為權威（10 頁面 34 個 table 節點實證 id 全部已含
 *  panel_ 前綴；葉節點 id 為真 DOM id；按鈕/面板 id===ref 等價）。id 缺失才回退 ref。 */
function domIdOf(node: TreeNode): string | null {
  return node.id || node.ref || null;
}

async function verifyNode(parent: Locator, node: TreeNode, deviations: Deviation[]): Promise<void> {
  for (const child of node.children || []) {
    const label = child._label || child.ref || child.id;
    // 無 DOM id 的節點類型：跳過（不報偏差）
    if (NO_DOM_ID_COMPONENT_TYPES.has(child.componentType || '')) {
      continue;
    }
    // 無 DOM id 的輸入狀態（唯讀／隱藏）：跳過存在性校驗（2026-09-29 coin 實證）
    if (NO_DOM_ID_INPUT_STATES.has(child.inputState || '')) {
      continue;
    }
    // 面板 / 容器節點（有 children）
    if (child.children && child.children.length > 0) {
      const domId = domIdOf(child);
      if (domId) {
        const panel = parent.locator(`[id="${domId}"]`);
        if (await panel.count() === 0) {
          deviations.push({
            element: label,
            kind: 'missing',
            severity: 'error',
            expected: domId,
            actual: 'not found',
          });
        } else if (child.componentType === 'table') {
          // table 容器：驗證存在即可，不遞歸列子樹——vxe 表格列以 data-colid 定位
          // （非 [id] 元素），列存在性由 PO colIdMap 機制負責（2026-09-08 20107 實證）
        } else {
          // 深入子節點（用面板 Locator 當新 parent，層級正確）
          await verifyNode(panel, child, deviations);
        }
      }
      continue;
    }
    // 葉子節點（欄位 / 按鈕）
    const domId = domIdOf(child);
    if (domId) {
      const locator = parent.locator(`[id="${domId}"]`);
      const count = await locator.count();
      if (count === 0) {
        // 動作按鈕/查詢/重置等非業務欄位 → warning；其餘 error
        const severity = isActionNode(child) ? 'warning' : 'error';
        deviations.push({
          element: label,
          kind: 'missing',
          severity,
          expected: domId,
          actual: 'not found',
        });
      }
    }
  }
}

/** 判斷是否為非業務操作節點（查詢/重置/按鈕等），用於偏差嚴重度分級。 */
function isActionNode(node: TreeNode): boolean {
  const ct = node.componentType || '';
  return ct.startsWith('button-') || ct === 'predicates-panel';
}

// ============================================================================
// 錯誤與成功提示（從 button-handlers.ts 遷移，語義屬「頁面狀態驗證」）
// ============================================================================

/**
 * 讀取頁面上的錯誤提示。
 *
 * 收集 .el-form-item__error 和 .el-message--error 的文字內容，去重後返回。
 *
 * @param page  Playwright Page
 * @returns     去重後的錯誤訊息陣列
 */
export async function readErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  const formErrors = await page.locator('.el-form-item__error').allTextContents();
  errors.push(...formErrors);
  const messages = await page.locator('.el-message--error').allTextContents();
  errors.push(...messages);
  return Array.from(new Set(errors));
}

/**
 * 讀取頁面上的警告提示。
 *
 * 收集 .el-message--warning 和 .el-form-item__warning 的文字內容，去重後返回。
 *
 * @param page  Playwright Page
 * @returns     去重後的警告訊息陣列
 */
export async function readWarnings(page: Page): Promise<string[]> {
  const warnings: string[] = [];
  const formWarnings = await page.locator('.el-form-item__warning').allTextContents();
  warnings.push(...formWarnings);
  const messages = await page.locator('.el-message--warning').allTextContents();
  warnings.push(...messages);
  return Array.from(new Set(warnings));
}

/**
 * 驗證操作成功（el-message--success 可見）。
 *
 * 適用於：提交/暫存/刪除後的成功提示驗證。
 *
 * @param page  Playwright Page
 */
export async function verifySuccess(page: Page): Promise<void> {
  await page.locator('.el-message--success').first().waitFor({ state: 'visible', timeout: 10000 });
}

// ============================================================================
// TotoRuleMessages 響應解析
//
// 規範依據：page-object-core/DESIGN.md §3.4
// 單參數函式（body），符合 Options Object 鐵律 0~1 參數例外。
// ============================================================================

/**
 * 從 response body 解析 TotoRuleMessages 結構。
 *
 * 判斷邏輯：
 *   body.classifiedMessages 存在 → 批量模式（forBatch: true）
 *   body.messagesInfo 存在      → 單筆模式（forBatch: false）
 *   兩者都不存在                → { hasMessages: false, ... }
 *
 * @param body  response.json() 解析後的 body
 * @returns     TotoRuleMessagesResult
 */
export function parseRuleMessages(body: unknown): TotoRuleMessagesResult {
  const empty: TotoRuleMessagesResult = {
    hasMessages: false,
    hasError: false,
    isBatch: false,
    warnings: [],
    errors: [],
    exceptions: [],
  };

  if (!body || typeof body !== 'object') return empty;
  const obj = body as Record<string, unknown>;

  // ---- 批量模式：classifiedMessages ----
  const classified = obj.classifiedMessages as Record<string, unknown> | undefined;
  if (classified && typeof classified === 'object') {
    const warnings = Array.isArray(classified.warning)
      ? (classified.warning as Array<Record<string, unknown>>).map((w) => ({
          severity: 'WARNING' as const,
          message: String(w.message ?? ''),
          recordName: w.recordName != null ? String(w.recordName) : undefined,
        }))
      : [];
    const errors = Array.isArray(classified.error)
      ? (classified.error as Array<Record<string, unknown>>).map((e) => ({
          severity: 'ERROR' as const,
          message: String(e.message ?? ''),
          recordName: e.recordName != null ? String(e.recordName) : undefined,
        }))
      : [];
    const exceptions = Array.isArray(classified.exception)
      ? (classified.exception as Array<Record<string, unknown>>).map((ex) => ({
          recordName: ex.recordName != null ? String(ex.recordName) : undefined,
          failureMessage: String(ex.failureMessage ?? ''),
        }))
      : [];

    const successInfo = obj.successInfo === true
      ? (() => {
          const batchResult = obj.batchActionResult as Record<string, unknown> | undefined;
          const domainResults = batchResult?.domainResults;
          const total = Array.isArray(domainResults) ? domainResults.length : 0;
          return `已提交 ${total} 筆，成功 ${warnings.length === 0 && errors.length === 0 ? total : total - errors.length} 筆`;
        })()
      : undefined;

    return {
      hasMessages: warnings.length + errors.length + exceptions.length > 0,
      hasError: errors.length > 0,
      isBatch: true,
      warnings,
      errors,
      exceptions,
      successInfo,
    };
  }

  // ---- 單筆模式：messagesInfo ----
  const messagesInfo = obj.messagesInfo as Record<string, unknown> | undefined;
  if (messagesInfo && typeof messagesInfo === 'object') {
    const messages = Array.isArray(messagesInfo.messages)
      ? (messagesInfo.messages as Array<Record<string, unknown>>).map((m) => ({
          severity: (String(m.severity ?? 'WARNING').toUpperCase() === 'ERROR' ? 'ERROR' : 'WARNING') as 'ERROR' | 'WARNING',
          message: String(m.message ?? ''),
        }))
      : [];
    return {
      hasMessages: messages.length > 0,
      hasError: messages.some((m) => m.severity === 'ERROR'),
      isBatch: false,
      warnings: messages.filter((m) => m.severity === 'WARNING'),
      errors: messages.filter((m) => m.severity === 'ERROR'),
      exceptions: [],
    };
  }

  return empty;
}

// ============================================================================
// 業務失敗摘要提取（clickAndCapture 默認阻斷 + spec 負例斷言共用）
//
// 判定契約（Toto 框架響應）：
//   1. classifiedMessages.exception[] → 批量失敗主載體（recordName + failureMessage）
//   2. classifiedMessages.error[]      → 批量錯誤行（recordName + message）
//   3. messagesInfo.messages ERROR     → 單筆錯誤（message）
//   4. problems[] with severity=ERROR  → 業務規則攔截（message）（如 bcbtj 單筆提交）
//   5. body.success === false          → 結果級失敗（message/summary），
//      並掃描 batchActionResult.domainResults 中 success=false 的行
// 返回：去空去重後的失敗清單 [{ id?, recordName?, message }]；無失敗 → []
// 規範依據：page-object-core/DESIGN.md §3.4、業務層執行指南（消費端為 docs/playwright-agent-guide.md）
//
// 【逐筆 `id`（v2 地基，design/08 §0 修訂記錄 v2／§5 步驟 2）】
// 批量提交響應的逐筆條目帶 `id`（真 SUT 契約：`domainResults:[{ id, recordName[, failureMessage] }]`，
// id 為 20 字元 base62 不透明字串、與列表響應 `content[].id` 同命名空間——Task 10 取樣）。
// v2 的「重選失敗筆」＝失敗筆 id → 列表 index → 按 index 勾選，故該 id 必須在此**原樣保留**。
// 規則：**僅在響應確實提供時**帶入（`String(...)` 正規化；`null`/`undefined` → `undefined`），
// 缺 id 的載體（classifiedMessages／success=false 頂層 message）不得因此改變既有行為或訊息。
// 去重鍵同時含 id（見函式末）：無 id 載體的去重行為逐字不變。
// ============================================================================

/** 逐筆 id 正規化：缺席／null → undefined（**不**允許 String(null) 變成 "null"）。 */
function toRowId(raw: unknown): string | undefined {
  return raw != null ? String(raw) : undefined;
}

export function summarizeBusinessFailures(body: unknown): Array<{ id?: string; recordName?: string; message: string }> {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  const out: Array<{ id?: string; recordName?: string; message: string }> = [];

  // ---- 批量模式：classifiedMessages（exception / error） ----
  const classified = obj.classifiedMessages as Record<string, unknown> | undefined;
  if (classified && typeof classified === 'object') {
    const exceptions = Array.isArray(classified.exception)
      ? (classified.exception as Array<Record<string, unknown>>).map((ex) => ({
          id: toRowId(ex.id),
          recordName: ex.recordName != null ? String(ex.recordName) : undefined,
          message: String(ex.failureMessage ?? ex.message ?? ''),
        }))
      : [];
    const errors = Array.isArray(classified.error)
      ? (classified.error as Array<Record<string, unknown>>).map((e) => ({
          id: toRowId(e.id),
          recordName: e.recordName != null ? String(e.recordName) : undefined,
          message: String(e.message ?? ''),
        }))
      : [];
    out.push(...exceptions, ...errors);
  }

  // ---- 單筆模式：messagesInfo 中 ERROR 級別 ----
  const messagesInfo = obj.messagesInfo as Record<string, unknown> | undefined;
  if (messagesInfo && typeof messagesInfo === 'object') {
    const msgs = Array.isArray(messagesInfo.messages) ? (messagesInfo.messages as Array<Record<string, unknown>>) : [];
    for (const m of msgs) {
      if (String(m.severity ?? 'WARNING').toUpperCase() === 'ERROR') {
        out.push({ message: String(m.message ?? '') });
      }
    }
  }

  // ---- 單筆模式：problems[]（如 bcbtj 單筆提交攔截） ----
  const problems = Array.isArray(obj.problems) ? obj.problems : [];
  for (const p of problems) {
    if (p && typeof p === 'object') {
      const prob = p as Record<string, unknown>;
      if (String(prob.severity ?? '').toUpperCase() === 'ERROR') {
        out.push({ message: String(prob.message ?? '') });
      }
    }
  }

  // ---- 結果級失敗：success=false / successCount+domainResults（真實響應：無 success 字段，行級 failureMessage） ----
  // 實際契約（批量操作）：
  //   { domainRecordName, ignoreWarning, successCount, domainResults: [{ id, recordName, failureMessage? }] }
  //   successCount=0 且 domainResults 非空 → 全部失敗；successCount < domainResults.length → 部分失敗
  const domainResults = Array.isArray(obj.domainResults) ? obj.domainResults : [];
  const batchResults = (() => {
    const br = obj.batchActionResult as Record<string, unknown> | undefined;
    return Array.isArray(br?.domainResults) ? br.domainResults : [];
  })();
  const collectDomainFailed = (drs: unknown[]): void => {
    for (const dr of drs as Array<Record<string, unknown>>) {
      if (!dr || typeof dr !== 'object') continue;
      const failureMsg = String(dr.failureMessage ?? '');
      const isFailed = dr.success === false || (dr.success !== true && Boolean(failureMsg));
      if (isFailed) {
        out.push({
          // v2 地基：逐筆條目帶 `id` → 原樣保留（僅在響應確實提供時；見上方函式註解）
          id: toRowId(dr.id),
          recordName: dr.recordName != null ? String(dr.recordName) : undefined,
          message: failureMsg || String(dr.message ?? ''),
        });
      }
    }
  };
  const allDomainResults = [...domainResults, ...batchResults];
  const resultFailed = obj.success === false
    || (allDomainResults.length > 0 && (obj as Record<string, unknown>).successCount === 0)
    || allDomainResults.some((dr) => dr && (dr as Record<string, unknown>).success === false
      || ((dr as Record<string, unknown>).success !== true && Boolean((dr as Record<string, unknown>).failureMessage)));
  if (resultFailed) {
    if (typeof obj.message === 'string' && obj.message) out.push({ message: obj.message });
    else if (typeof obj.summary === 'string' && obj.summary) out.push({ message: obj.summary });
    else if (typeof obj.messageInfo === 'string' && obj.messageInfo) out.push({ message: obj.messageInfo });
    collectDomainFailed(allDomainResults);
  }

  // 去空 + 去重
  //
  // 去重鍵含逐筆 `id`（v2 地基）：id 缺席時該段為空字串 ⇒ **既有載體（無 id）的去重行為逐字不變**；
  // 有 id 時則避免「同 recordName ＋ 同文案但**不同筆**」被折成一筆而丟掉其中一筆的 id
  // （v2 要靠 id 逐筆重選，丟 id 等於少重投一筆）。
  const seen = new Set<string>();
  return out.filter((f) => {
    if (!f.message) return false;
    const key = `${f.id ?? ''}|${f.recordName ?? ''}|${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
