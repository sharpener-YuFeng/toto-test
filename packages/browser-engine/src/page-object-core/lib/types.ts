/**
 * Page Object 核心型別定義
 *
 * 本文件定義 Page Object 架構中所有模組共享的型別。
 * 規範依據：page-object-refactoring-plan.md §2 目標架構
 *
 * 四大鐵律-組織結構鐵律：型別統一定義於此，禁止各模組自行重複定義。
 */
import type { Locator, Page } from '@playwright/test';

// ============================================================================
// 樹形控件節點（TreeNode）— 對應 models/page/*.json 的 pageModel.children
// ============================================================================

/**
 * 樹形控件節點（原始 pageModel 樹的節點）。
 *
 * 對應 `models/page/*.json` 的 `pageModel` 控件樹結構，用於：
 * - 生成的 Page Object 方法（每面板一個 fill）
 * - verifyPageModel 遞迴遍歷驗證 DOM
 * - PAGE_MODEL 內嵌樹（PO 點擊前的特性權限檢查 findButtonByFeature）
 *
 * 原始 pageModel 節點字段較多，本型別只聲明 Page Object 需要的子集，
 * 其餘字段（name/propertyType/targetPageId/_featureId 等）以可選字段保留，
 * 避免「模型完整照實輸出」的樹在型別上被截斷。
 *
 * 規範依據：page-object-refactoring-plan.md §2 目標架構（保留樹形，不拍平）
 */
export interface TreeNode {
  /** 控件節點 ID（唯一） */
  id?: string;
  /** data-ref 屬性值（四層定位 L3/L4 用） */
  ref?: string;
  /** 節點名稱（按鈕 name / 表格 name 等；pageModel 原始字段） */
  name?: string;
  /** 組件類型（predicates-panel/form-panel/table/action-panel/input/select/button 系等） */
  componentType?: string;
  /** 屬性路徑（可選） */
  propertyPath?: string;
  /** 屬性類型（simple-text/date-time/money/many-to-one/...；原始字段） */
  propertyType?: string;
  /** 輸入狀態（default/view/hidden/read_only） */
  inputState?: string;
  /** 中文標籤（_label） */
  _label?: string;
  /** 是否必填（_required） */
  _required?: boolean;
  /** 字典名（standard-catalog 類型時使用，供選項取數對照） */
  dictName?: string;
  /** 固定選項列表（硬編碼選項，由 generate-model-context 寫入，供 agent 參考有效值） */
  _options?: OptionItem[];
  /** 按鈕特性權限 id（生成器由 Vue v-if="grantedPermissions.features['xxx']" 注入） */
  _featureId?: string;
  /** button-open-page 目標頁 id（原始字段） */
  targetPageId?: string;
  /** button-open-page 打開方式（tab/dialog/page；原始字段） */
  openType?: string;
  /** 子節點（面板/容器節點才有） */
  children?: TreeNode[];
}

/**
 * 原始 pageModel 樹節點（供 PO 內嵌 PAGE_MODEL 使用）。
 *
 * 與 {@link TreeNode} 的區別：TreeNode 只聲明 Page Object 需要的字段子集；
 * 原始 pageModel 節點字段極多（defaultValue/queryOnPageReady/_requestUrl/actionType/
 * confirmOptions/tableEdit 等），本型別透過索引簽名容納全部原始字段，
 * 同時保留 TreeNode 的已知字段（含 _featureId），供 findButtonByFeature 等查詢。
 *
 * 規範依據：page-object-refactoring-plan.md §2 目標架構（保留樹形，不拍平）
 */
export interface PageModelNode extends TreeNode {
  /** 原始 pageModel 節點的其餘字段（defaultValue/queryOnPageReady/_requestUrl/actionType 等） */
  [key: string]: unknown;
  /** 子節點（遞迴為 PageModelNode，容納原始字段；覆寫 TreeNode.children 的 TreeNode[]） */
  children?: PageModelNode[];
  /** 依 selector 查詢節點（$M 語法子集，以自身為樹根；attachPageModelMethods 綁定） */
  findNode(selector: string, opts?: import('./page-model-utils').FindNodeOptions): Record<string, unknown> | Record<string, unknown>[] | null;
  /** 依 ref 精確查詢（以自身為樹根） */
  getNodeByRef(ref: string): Record<string, unknown> | null;
  /** 依 id 精確查詢（以自身為樹根） */
  getNodeById(id: string): Record<string, unknown> | null;
  /** 依 _featureId 反查按鈕節點（以自身為樹根） */
  findButtonByFeature(featureId: string): Record<string, unknown> | null;
  /** 節點中文名（_label → name → ref → id） */
  nodeLabel(): string;
}

// ============================================================================
// 頁面模型（PageModel）結構型別
// ============================================================================

/** 頁面模型根結構 */
export interface PageModelData {
  /** 頁面基本資訊（id 用於四層定位的 L2 DOM Page） */
  model: PageModelMeta;
  /** 表單欄位列表 */
  formFields: FormField[];
  /** 表格列表 */
  tables: TableDef[];
  /** 按鈕列表 */
  buttons: ButtonDef[];
  /** 多對一關聯（可選） */
  manyToOne?: Record<string, ManyToOneRelation>;
}

/** 頁面基本資訊 */
export interface PageModelMeta {
  /** 頁面 ID（對應 DOM 的 data-page-id 屬性，用於 L2 定位） */
  id: string;
  /** 頁面中文名稱 */
  name: string;
}

// ============================================================================
// 表單欄位（FormField）
// ============================================================================

// ============================================================================
// 選項（Option）— 用於 select/radio/checkbox 等有固定選項的組件
// ============================================================================

/** 固定選項項（硬編碼選項，供 agent 參考有效值） */
export interface OptionItem {
  /** 顯示文字 */
  label: string;
  /** 選項值 */
  value: string | number | boolean;
}

/** 表單欄位定義 */
export interface FormField {
  /** DOM id 屬性值（用於 L4 Component 定位，[id="..."] 選擇器） */
  id: string;
  /** 舊版 data-ref 屬性值（向後相容，DOM 實際使用 id） */
  ref: string;
  /** 中文標籤 */
  label: string;
  /** 組件類型（text/select/date/radio/tree/base-tree/textarea/decimal/input/...） */
  componentType: string;
  /** 是否必填 */
  required?: boolean;
  /** 屬性路徑（可選，用於資料映射） */
  propertyPath?: string;
  /** 屬性類型（simple-text/date-time/money/many-to-one/...） */
  propertyType?: string;
  /** 字典名（standard-catalog 類型時使用） */
  dictName?: string;
  /** 輸入狀態（default/view/hidden/read_only） */
  inputState?: string;
  /** 自定義組件名稱（可選，用於匹配 customHandlers） */
  customComponentName?: string;
  /** 固定選項列表（硬編碼選項，供 agent 參考有效值） */
  _options?: OptionItem[];
}

// ============================================================================
// 表格（Table）
// ============================================================================

/** 表格欄位列定義 */
export interface TableColumn {
  /** DOM id 屬性值（用於 L5 Cell 定位，[id="..."] 選擇器） */
  id: string;
  /** 舊版 data-ref 屬性值（向後相容，DOM 實際使用 id） */
  ref: string;
  /** 中文標籤 */
  label: string;
  /** 組件類型（text/select/date/tree/...） */
  componentType: string;
  /** 自定義組件名稱（可選，用於匹配 customHandlers） */
  customComponentName?: string;
  /** 屬性路徑（可選） */
  propertyPath?: string;
  /** 屬性類型（可選） */
  propertyType?: string;
  /** 選項元數據（radio/switch 等生成器寫入；運行時按需讀取） */
  _options?: Array<{ label: string; value: unknown }>;
}

/**
 * 表格行內按鈕（操作列）定義。
 *
 * ref 為「靜態前綴」：運行時 DOM 上 id 是「靜態前綴 + $$ + row.id」拼接，
 * 行內定位一律以 getRowComponent（[id^="前綴$$"] 前綴匹配）處理，禁止精確匹配。
 */
export interface TableAction {
  /** 靜態 id 前綴（models/page/*.json 中 table-actions-column 子樹按鈕的 id） */
  ref: string;
  /** 中文標籤 */
  label: string;
  /** 二次確認彈窗元數據（可選，有此值時行內 click 方法保留確認處理） */
  confirm?: ConfirmMeta;
}

/** 表格定義 */
export interface TableDef {
  /** 表格中文名稱 */
  name: string;
  /** 表格 DOM id（用於 L3 Panel 定位，[id="..."] 選擇器） */
  ref: string;
  /** 新增行按鈕的 DOM id（可選） */
  addButtonRef?: string;
  /** 列定義陣列 */
  columns: TableColumn[];
  /** 操作列行內按鈕（可選，由 table-actions-column 子樹提取） */
  actions?: TableAction[];
}

// ============================================================================
// 按鈕（Button）
// ============================================================================

/**
 * 按鈕二次確認彈窗中繼。
 * - kind='action'：Vue doAction confirmOptions 解析所得。
 * - kind='dirtyCheck'：button-close 關閉按鈕的 dirtyCheck 固定預設（確認關閉不保存）；僅資料 dirty 時才彈。
 * - 事實型（無 kind）：page.json _confirm 透傳（doAction 彈窗元數據採集），分發優先於 kind。
 */
export interface ConfirmMeta {
  kind?: 'action' | 'dirtyCheck';
  /** 提示語（el-message-box 的 message 內容） */
  message?: string;
  /** 確認按鈕文本（預設「確認」） */
  confirmText: string;
  /** 取消按鈕文本（預設「取消」） */
  cancelText: string;
  /** dirtyCheck 專用：僅資料 dirty 才彈（預設 true） */
  dirty?: boolean;
  /** 框架事實欄位（page.json _confirm 透傳；與 kind 並存，分發優先於 kind） */
  actionName?: string;
  withComment?: boolean;
  commentTitle?: string;
  commentRequire?: boolean;
  /** 按鈕信息（hook 上下文用） */
  label?: string;
  ref?: string;
  componentType?: string;
  requestUrl?: string;
}

/** 按鈕定義 */
export interface ButtonDef {
  /** DOM id 屬性值（用於 L4 Component 定位，[id="..."] 選擇器） */
  ref: string;
  /** 中文標籤 */
  label: string;
  /** 按鈕組件類型（button-query/button-reset/button-entity/button-workflow/...） */
  componentType?: string;
  /** 操作類型（workflow/entity/close/...） */
  actionType?: string;
  /** 確認彈窗元數據（可選，有此值時點擊後自動處理確認彈窗） */
  confirm?: ConfirmMeta;
}

/**
 * clickButton 參數物件（型別統一收斂於本檔，button-handlers.ts 實現並 re-export）。
 * confirmMode/comment/dialog 為事實型 confirmMeta（actionName/withComment/message）分發用。
 */
export interface ClickButtonOptions {
  button: Locator;
  confirmMeta?: ConfirmMeta;
  page?: Page;
  /** 'confirm'（預設）| 'cancel'；僅事實型 confirmMeta 生效 */
  confirmMode?: 'confirm' | 'cancel';
  /** withComment 彈窗的意見文本（可選） */
  comment?: string;
  /** hook 自由載荷（如 { reviewer: 'ID-S04' }） */
  dialog?: Record<string, unknown>;
}

// ============================================================================
// 關聯（Relation）
// ============================================================================

/** 多對一關聯定義 */
export interface ManyToOneRelation {
  /** 關聯實體名稱 */
  entityName?: string;
  /** 關聯目標頁面 ID */
  targetPageId?: string;
}

// ============================================================================
// 偏差（Deviation）— 用於 verifyPageModel
// ============================================================================

/** 驗證偏差記錄 */
export interface Deviation {
  /** 元素名稱 */
  element: string;
  /** 偏差類型（missing） */
  kind: string;
  /** 嚴重程度（error/warning） */
  severity: string;
  /** 預期的 id/ref */
  expected: string;
  /** 實際結果 */
  actual: string;
}

// ============================================================================
// 自定義組件處理器（ComponentHandler）
// ============================================================================

/**
 * 自定義組件處理器類型
 *
 * 用於 fillByType 函數的 customHandlers 參數，
 * 允許業務層注入自定義組件的處理邏輯。
 *
 * 規範依據：skills/docs/skill-vs-salary-separation.md §3.2
 * 通用核心庫不包含任何業務屬性，通過此類型實現擴展。
 *
 * @param locator  已定位的組件 Locator
 * @param value    輸入值
 */
export type ComponentHandler = (locator: import('@playwright/test').Locator, value: string) => Promise<void>;

// ============================================================================
// 填寫來源層級（FillSource）
// ============================================================================

/**
 * 填寫來源（L4 容器語義）——沿填寫鏈路由調用端顯式傳遞。
 *
 * 六層定位鏈上「L4 容器」是表單項還是表格 cell，只有調用端知道：
 * `fillForm` 收斂到 `.el-form-item`，`fillTable` / `fillTableRow` 收斂到 `td[data-colid]`；
 * 到了 L5/L6 只剩一個 Locator，語義已丟失。需要此語義的終端輸入函數
 * （如 fillTextarea 的行內 CellInputDialog 偵測——`showCellInputDialog` 只存在於
 * BaseTableMix 表格行編輯，表單項欄位永遠不會彈窗）由此參數取得，避免用 DOM 嗅探猜測。
 *
 * 缺省（未提供）：調用端不在已知鏈路上（如業務層 customHandler 直調 fillByType），
 * 由終端函數自行以 DOM 兜底判別。
 */
export type FillSource = 'formItem' | 'tableCell';

// ============================================================================
// TotoRuleMessages 類型（業務規則校驗提示）
// ============================================================================

/**
 * TotoRuleMessages 中的單條規則消息。
 *
 * 對應 toto-ff submitForm / batchHandler 返回的 business rule messages。
 */
export interface RuleMessage {
  /** 嚴重度：ERROR = 阻斷提交，WARNING = 可忽略，EXCEPTION = 系統異常 */
  severity: 'ERROR' | 'WARNING' | 'EXCEPTION';
  /** 消息內容 */
  message: string;
  /** 記錄名稱（批量模式：vxe-table 每行對應的 recordName） */
  recordName?: string;
}

/**
 * TotoRuleMessages 解析結果（從 response body 提取）。
 *
 * 判斷邏輯：
 *   body.classifiedMessages 存在 → 批量模式（forBatch: true）
 *   body.messagesInfo 存在      → 單筆模式（forBatch: false）
 *   兩者都不存在                → { hasMessages: false }
 */
export interface TotoRuleMessagesResult {
  /** 是否有規則消息（= TotoRuleMessages 會顯示） */
  hasMessages: boolean;
  /** 是否有 ERROR 級別（ERROR 存在時「繼續提交」disabled） */
  hasError: boolean;
  /** 是否為批量模式（有 vxe-table 警告列表 + 全選 checkbox） */
  isBatch: boolean;
  /** 警告列表（批量模式每筆有 recordName） */
  warnings: RuleMessage[];
  /** 錯誤列表（批量模式每筆有 recordName） */
  errors: RuleMessage[];
  /** 異常列表（批量模式每筆有 failureMessage） */
  exceptions: Array<{ recordName?: string; failureMessage: string }>;
  /** 成功摘要（批量模式：「已提交 X 筆，成功 Y 筆」） */
  successInfo?: string;
}
