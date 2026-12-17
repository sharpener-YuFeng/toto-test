/**
 * 統一選項取數監聽器（option-collector）
 *
 * 職責：一次掛載全接管選項來源，按「頁面 + 登入用戶」維度收集。
 *  - workflow 事件：響應頭含 x-toto-workflow-task-events（任何 URL）
 *  - 字典：URL 含 /dict/get-dictionaries
 *  - 多對一：URL 含 /selectable-domain-object/get-non-hierarchical（樹為 get-hierarchical）
 *  - 寫死選項：page.json 的 pageModel _options（純函數 extractHardcodedOptions，非監聽）
 *
 * 設計約束（鐵律）：
 *  - 只監聽不攔截：僅 page.on('response')，不碰 page.route，避免影響既有 waitForResponse / clickAndCapture
 *  - 異常收集（HTTP 4xx/5xx + success=false）由 response-hub 承擔，本模組不再重複（防雙監聽雙打印）
 *  - 歸屬採「上下文標記」：login 後 setAccount、gotoMenu/開單後 setPage；每個響應快照 { account, pageName, ts }
 *  - 落盤位置：hub-output/<slug>/<account>/<pageName>/{dictionaries,selectable-options,events}.json
 *    （探索 dump 與執行收尾共用同一樹；dump 為「讀舊檔＋合併去重」而非覆蓋，探索/執行互不沖刷）
 *  - 請求時間線不再由本模組產出（requests-live.jsonl 由 response-hub 統一承擔，含三維歸屬）
 *  - selectable-options.json 輸出格式與 allocate-keys per-field 解析相容
 * 規範依據：skills/docs/skill-vs-salary-separation.md、page-object-core/DESIGN.md §11
 */
import { Page, Response } from '@playwright/test';
import { TreeNode } from './types';
import { emitRequiredEvidence, getRuntime, resolveRuntimePath } from '../../shared/runtime';

// ============================================================================
// 型別
// ============================================================================

/** 多對一選項元素（保留原始欄位名，allocate-keys 讀 value / extData0.*） */
export interface ManyToOneOption {
  value?: unknown;
  label?: string;
  [key: string]: unknown;
}

/** 多對一選項記錄（輸出格式與 allocate-keys per-field 相容） */
export interface ManyToOneRecord {
  source: 'manyToOne';
  fieldName?: string;
  domainType: string;
  propertyPath?: string;
  hierarchical?: boolean;
  options: ManyToOneOption[];
}

/** 頁面 + 帳號維度收集的選項集合 */
export interface PageOptionCollection {
  dictionaries: Record<string, unknown[]>;
  selectableOptions: ManyToOneRecord[];
  events: unknown[];
}

// 請求時間線條目（RequestLogEntry）與異常請求條目（RequestErrorEntry）
// 已遷移至 response-types.ts（異常收集職責由 response-hub 承擔）。

/** 監聽器實例：上下文標記 + 查詢 + 落盤 */
export interface OptionMonitor {
  /** 標記當前登入帳號 */
  setAccount(options: { account: string }): void;
  /** 標記當前頁面 */
  setPage(options: { pageName: string }): void;
  /** 按頁面 + 帳號查詢已收集選項 */
  get(options: { account: string; pageName: string }): PageOptionCollection;
  /** 將原始選項交給受控 runtime sink；不直接寫檔或與其他運行合併。 */
  dump(options: { slug: string }): Promise<{ written: string[] }>;
}

/** attachOptionMonitor 選項 */
export interface AttachOptionMonitorOptions {
  /** 監聽目標頁 */
  page: Page;
  /** runtime.outputDirectory 下的相對分類目錄 */
  outputRoot?: string;
}

/** extractHardcodedOptions 入參 */
export interface ExtractHardcodedOptionsOptions {
  /** pageModel 樹（models/page/<module>/<Page>.json 的 pageModel） */
  tree: TreeNode;
  /** 要收集的組件型別（預設 select/radio/radio-button/checkbox） */
  componentTypes?: string[];
}

/** 寫死選項結果 */
export interface HardcodedOptionEntry {
  field: string;
  label?: string;
  dictName?: string;
  options: { label: string; value: string | number | boolean }[];
}

// ============================================================================
// 內部：解碼與解析（容錯）
// ============================================================================

/** 事件選項解碼：優先 decodeURIComponent → JSON.parse 取 .value，失敗回退 base64（容錯，最後原串）。 */
function decodeWorkflowTaskEvents(raw: string): unknown {
  try {
    const json = JSON.parse(decodeURIComponent(raw));
    if (json && typeof json === 'object' && 'value' in json) return (json as { value?: unknown }).value;
    return json;
  } catch { /* 往下試 base64 */ }
  try {
    const json = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    if (json && typeof json === 'object' && 'value' in json) return (json as { value?: unknown }).value;
    return json;
  } catch {
    // 兩種解碼皆失敗 → 靜默保留原串（不中斷）
  }
  return raw;
}

/** 解包 { data } 包裝層。 */
function unwrapData(body: unknown): unknown {
  if (body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)) {
    const inner = (body as Record<string, unknown>).data;
    if (inner !== null && inner !== undefined) return inner;
  }
  return body;
}

/** 字典響應體解析：dictName → options[]（容錯多層包裝）。 */
function parseDictBody(body: unknown): Record<string, unknown[]> | null {
  const data = unwrapData(body);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const out: Record<string, unknown[]> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (Array.isArray(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** 多對一響應體解析：options[]（相容數組 / { content: [...] } / 再解一層 data）。 */
function parseManyToOneBody(body: unknown): unknown[] | null {
  const data = unwrapData(body);
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    const content = (data as { content?: unknown }).content;
    if (Array.isArray(content)) return content;
  }
  return null;
}

/** 陣列去重（以 JSON 序列化為鍵，保留泛型）。 */
function dedupeByJson<T>(arr: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of arr) {
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/** 目錄名安全化（Windows 保留字元替換）。 */
function safeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 100) || 'unknown';
}

// ============================================================================
// 內部：收集桶
// ============================================================================

interface Bucket {
  account: string;
  pageName: string;
  dictionaries: Record<string, unknown[]>;
  selectableOptions: ManyToOneRecord[];
  events: unknown[];
}

/** 桶鍵（account + pageName 複合）。 */
function bucketKey(account: string, pageName: string): string {
  return `${account}\u0000${pageName}`;
}

// ============================================================================
// 匯出：掛載監聽器
// ============================================================================

/**
 * 掛載統一選項監聽器。
 * 一次 page.on('response') 全接管：選項收集（字典/多對一/workflow）+ 請求時間線。
 * 異常收集（HTTP 4xx/5xx + success=false）由 response-hub 承擔，本模組不再重複。
 * 不攔截、不重寫，不影響既有 waitForResponse / clickAndCapture。
 */
export function attachOptionMonitor(options: AttachOptionMonitorOptions): OptionMonitor {
  const { page, outputRoot } = options;
  const runtime = getRuntime();
  if (outputRoot) resolveRuntimePath(runtime.outputDirectory, outputRoot);

  let currentAccount = 'unknown';
  let currentPage = 'unknown';
  const buckets = new Map<string, Bucket>();

  const getOrCreateBucket = (account: string, pageName: string): Bucket => {
    const key = bucketKey(account, pageName);
    let b = buckets.get(key);
    if (!b) {
      b = { account, pageName, dictionaries: {}, selectableOptions: [], events: [] };
      buckets.set(key, b);
    }
    return b;
  };

  /** 按 domainType+propertyPath 找既有 m21 記錄（合併 options）。 */
  const upsertM21 = (bucket: Bucket, rec: ManyToOneRecord): void => {
    const existing = bucket.selectableOptions.find(
      (e) => e.domainType === rec.domainType && (e.propertyPath ?? '') === (rec.propertyPath ?? '')
    );
    if (existing) {
      existing.options = dedupeByJson([...(existing.options ?? []), ...(rec.options ?? [])]);
    } else {
      bucket.selectableOptions.push(rec);
    }
  };

  const handleResponse = async (response: Response): Promise<void> => {
    // 監聽為旁路，任何解析失敗僅記錄，不得影響測試主流程
    try {
      await handleResponseInner(response);
    } catch (e) {
    console.error(`[option-collector] 處理響應失敗 (status=${response.status()})`);
    }
  };

  const handleResponseInner = async (response: Response): Promise<void> => {
    const req = response.request();
    const reqType = req.resourceType();
    if (reqType !== 'xhr' && reqType !== 'fetch') return; // 只處理資料請求

    const url = req.url();
    const account = currentAccount;
    const pageName = currentPage;

    const headers = await response.allHeaders().catch(() => ({} as Record<string, string>));

    // ── 選項收集 ──
    const bucket = getOrCreateBucket(account, pageName);

    // 2.1 workflow 事件（響應頭）
    if (headers['x-toto-workflow-task-events']) {
      const events = decodeWorkflowTaskEvents(headers['x-toto-workflow-task-events']);
      if (Array.isArray(events)) {
        bucket.events = dedupeByJson([...bucket.events, ...events]);
      } else if (events !== undefined && events !== null) {
        bucket.events = dedupeByJson([...bucket.events, events]);
      }
    }

    // 2.2 / 2.3 需要回應體的分支（字典 / 多對一）才讀 body
    const needsBody = url.includes('/dict/get-dictionaries') || url.includes('/selectable-domain-object/');
    if (!needsBody) return;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return; // 非 JSON（如附件下載），不收集選項
    }

    // 2.2 字典
    if (url.includes('/dict/get-dictionaries')) {
      const dicts = parseDictBody(body);
      if (dicts) {
        for (const [name, opts] of Object.entries(dicts)) {
          bucket.dictionaries[name] = dedupeByJson([...(bucket.dictionaries[name] ?? []), ...opts]);
        }
      }
    }

    // 2.3 多對一（含層級樹）
    if (url.includes('/selectable-domain-object/')) {
      const opts = parseManyToOneBody(body);
      if (opts !== null) {
        const postData = req.postDataJSON() as { domainType?: string; propertyPath?: string; hierarchical?: boolean } | null | undefined;
        upsertM21(bucket, {
          source: 'manyToOne',
          domainType: String(postData?.domainType ?? ''),
          propertyPath: postData?.propertyPath ? String(postData.propertyPath) : undefined,
          hierarchical: postData?.hierarchical ?? undefined,
          options: opts as ManyToOneOption[],
        });
      }
    }
  };

  page.on('response', handleResponse);

  return {
    setAccount: ({ account }) => { currentAccount = account || 'unknown'; },
    setPage: ({ pageName }) => { currentPage = pageName || 'unknown'; },
    get: ({ account, pageName }) => {
      const b = buckets.get(bucketKey(account, pageName));
      return b
        ? { dictionaries: b.dictionaries, selectableOptions: b.selectableOptions, events: b.events }
        : { dictionaries: {}, selectableOptions: [], events: [] };
    },
    dump: async ({ slug }) => {
      const written: string[] = [];
      for (const b of buckets.values()) {
        const base = [safeName(outputRoot ?? 'options'), safeName(slug), safeName(b.account), safeName(b.pageName)];
        const entries: Array<[string, unknown]> = [
          ['dictionaries.json', b.dictionaries],
          ['selectable-options.json', b.selectableOptions],
          ['events.json', b.events],
        ];
        for (const [filename, data] of entries) {
          const name = [...base, filename].join('/');
          await emitRequiredEvidence({
            kind: 'options',
            name,
            mimeType: 'application/json; charset=utf-8',
            content: JSON.stringify(data, null, 2),
            metadata: { account: b.account, pageName: b.pageName, filename },
          });
          written.push(name);
        }
      }
      return { written };
    },
  };
}

// ============================================================================
// 匯出：page.json 寫死選項（非監聽）
// ============================================================================

const DEFAULT_OPTION_COMPONENT_TYPES = ['select', 'radio', 'radio-button', 'checkbox'];

/** 從 pageModel 樹遞迴收集帶 _options 的節點（寫死選項，供造數 agent 參考）。 */
export function extractHardcodedOptions(options: ExtractHardcodedOptionsOptions): HardcodedOptionEntry[] {
  const { tree, componentTypes = DEFAULT_OPTION_COMPONENT_TYPES } = options;
  const out: HardcodedOptionEntry[] = [];

  const walk = (node: TreeNode): void => {
    if (!node) return;
    if (node._options && node._options.length > 0) {
      const type = node.componentType ?? '';
      if (componentTypes.includes(type) || componentTypes.length === 0) {
        out.push({
          field: node.ref ?? node.id,
          label: node._label,
          dictName: node.dictName,
          options: node._options.map((o) => ({ label: o.label, value: o.value })),
        });
      }
    }
    if (node.children) node.children.forEach(walk);
  };
  walk(tree);
  return out;
}
