/**
 * 統一響應監聽中心（response-hub）
 *
 * 職責：全局 page.on('response') 全接管所有 XHR/fetch 響應——
 *   - 完整網絡請求日誌（request log）：含請求發出時間/耗時/Content-Type/requestId/請求體與響應體摘要，
 *     agent 可見所有額外/自定義請求，不再「不知道請求過」；每條請求**即時落盤**
 *     requests-live.jsonl（含 biz/account/pageName/run 歸屬），用例結束/崩潰都不丟
 *   - 異常收集（唯一來源）：HTTP 4xx/5xx（x-toto-* 診斷頭解碼）+ 任何 status 下 success=false 的業務失敗；
 *     option-collector 不再重複收集（防雙監聽雙打印）；異常即時落盤 errors-live.jsonl
 *   - 請求與響應原始內容不落盤；業務錯誤只在內存中分類
 *   - 響應緩衝池（ring buffer）＋ 訂閱者匹配：waitForResponse 雙模式
 *     （先查已緩衝、再訂閱新到達），解決 clickAndCapture「先掛監聽仍漏抓」的時序問題
 *   - 可選委派選項收集（collectOptions=true，探索/造數階段）：內部復用 option-collector
 *
 * 設計約束（鐵律）：
 *   - 只監聽不攔截：僅 page.on('response') / page.on('request')，不碰 page.route，不影響既有 waitForResponse 語義
 *   - 請求時間：以 page.on('request') 記錄發出時間（WeakMap<Request, ts>），response.request() 為同一實例精確取回
 *   - option-collector 專責選項收集：本模組透過組合（attachOptionMonitor）復用，異常收集不重複
 *   - 向後兼容：getResponseHub(page) 找不到 hub 時，waitForPageResponse* 回退到 page.waitForResponse，
 *     行為與改動前完全一致（未經 createTestContext 建頁的舊測試不受影響）
 *   - 緩衝池只存響應引用（不預讀 body），記憶體有界（預設 200 條）
 *   - 任何持久化都由 runtime.onEvidence 受控處理；本模組不直接寫文件
 *
 * 規範依據：page-object-core/DESIGN.md §11、skills/docs/skill-vs-salary-separation.md
 */
import type { Page, Request as PlaywrightRequest, Response } from '@playwright/test';
import { attachOptionMonitor } from './option-collector';
import type { OptionMonitor, PageOptionCollection } from './option-collector';
import type { GrantedPermissions, RequestErrorEntry, RequestLogEntry } from './response-types';
import { summarizeBusinessFailures } from './verify';
import { getRuntime } from '../../shared/runtime';

// ============================================================================
// 型別
// ============================================================================

/** 緩衝響應條目（只存引用，不預讀 body） */
export interface BufferedResponse {
  response: Response;
  ts: number;
  /** 請求發出時間（有的話） */
  requestTs?: number;
  /** 單頁內單調遞增的請求序號；用於排除重查邊界前已發出的晚到響應。 */
  requestSeq?: number;
  url: string;
  method: string;
  status: number;
}

/** attachResponseHub 選項 */
export interface AttachResponseHubOptions {
  /** 監聽目標頁 */
  page: Page;
  /** 同時啟用選項收集（內部復用 option-collector；預設 false，createTestContext 已默認開啟） */
  collectOptions?: boolean;
  /** runtime.outputDirectory 下的相對選項分類目錄 */
  outputRoot?: string;
  /** 緩衝池大小（預設 200，超出丟棄最舊） */
  bufferSize?: number;
  /** 異常即時回調（HTTP 失敗 或 success=false 業務失敗） */
  onError?: (err: RequestErrorEntry) => void;
  /** 偵測 200 但 success=false 的業務失敗（需讀取 body，預設 true） */
  detectBusinessErrors?: boolean;
  /** 已移除的直接落盤路徑；傳入會使掛載失敗。 */
  autoLogDir?: string;
  /** 已移除的原始請求體/響應體落盤開關；傳入 true 會使掛載失敗。 */
  fullBodies?: boolean;
}

/** waitForResponse 選項 */
export interface WaitForResponseOptions {
  /** URL 匹配子串 */
  urlPattern: string;
  /** 逾時（毫秒，預設 15000） */
  timeoutMs?: number;
  /** 只匹配 2xx（searchGuide 等「僅加速、不阻斷」場景） */
  only2xx?: boolean;
}

/** waitForPageResponse / waitForPageResponseSafe 選項（含 page；hub 缺省時回退到 page.waitForResponse） */
export interface WaitForPageResponseOptions extends WaitForResponseOptions {
  page: Page;
}

/** 全局響應中心實例 */
export interface ResponseHub {
  /** 等待匹配 urlPattern 的響應（雙模式：先查緩衝池，再訂閱新到達） */
  waitForResponse(opts: WaitForResponseOptions): Promise<Response>;
  /** 等待匹配 urlPattern 的響應（逾時回 null，不拋錯） */
  waitForResponseSafe(opts: WaitForResponseOptions): Promise<Response | null>;
  /** 異常請求清單（HTTP 4xx/5xx + 任何 status 的 success=false 業務失敗） */
  getErrors(): RequestErrorEntry[];
  /** 網絡元數據日誌（不包含請求體或響應體） */
  getRequestLog(): RequestLogEntry[];
  /** 查詢最近 N 條匹配響應（預設最近 10 條，新的在前） */
  getRecentResponses(opts?: { urlPattern?: string; limit?: number }): BufferedResponse[];
  /** 取得最近一次 page.on('request') 的單調序號。 */
  getLatestRequestSequence(): number;
  /** 啟用選項收集（探索/造數階段；attachResponseHub 傳 collectOptions 時自動調用） */
  enableOptionCollection(options?: { outputRoot?: string }): void;
  /** 卸載監聽 */
  detach(): void;

  // ---- 授權快照查詢 ----
  /** 查最近一條匹配 urlPattern 的授權快照（無匹配或從未捕獲回 undefined） */
  getGrantedPermissions(opts?: { urlPattern?: string }): GrantedPermissions | undefined;
  /** 查某 featureId 是否已授權；快照缺失（從未捕獲）回 undefined */
  hasFeature(featureId: string, opts?: { urlPattern?: string }): boolean | undefined;

  // ---- 選項收集委派（enableOptionCollection 後可用，行為與 option-collector 一致） ----
  setAccount(options: { account: string }): void;
  setPage(options: { pageName: string }): void;
  get(options: { account: string; pageName: string }): PageOptionCollection;
  dump(options: { slug: string }): Promise<{ written: string[] }>;
}

// ============================================================================
// 內部：診斷頭解碼（異常收集的專屬職責，由 response-hub 承擔）
// ============================================================================

/** 錯誤頭解碼（base64，失敗回退原串）。 */
function decodeHeaderValue(raw: string): string {
  try {
    return Buffer.from(raw, 'base64').toString('utf8');
  } catch {
    return raw;
  }
}

/** 收集診斷相關原始響應頭（x-toto-* 前綴 + 含 request-id），供 request-errors 直接定位。 */
function pickDiagnosticHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.startsWith('x-toto-') || k.includes('request-id')) out[k] = v;
  }
  return out;
}

/**
 * 讀「錯誤文案響應頭」並解碼成可掃描文字（T18）。
 *
 * 由來（design/08 §10.5 真環境實證）：`400` 的**鎖文案可能只出現在響應頭** `x-toto-error-message`
 * （base64），body 為空——而樂觀鎖的分類器只掃 `body`／`bodyText` 時**永遠看不到它**，
 * 於是該重試的一點沒重試，直接以「響應非 2xx」失敗。
 *
 * 口徑刻意與本檔既有 `extractInterceptDetails`（`resp.headers()?.['x-toto-error-message']`）**一致**：
 *  - 鍵**一律小寫**（Playwright `headers()`／`allHeaders()` 都回小寫；用原大小寫比對＝恆不命中）；
 *  - **只取 message 頭**，不把 `x-toto-error-call-stack` 拉進歸因面（實測 14 條真 500 的
 *    call-stack 無一條含鎖文案，拉進來只會擴大誤判面）；
 *  - 解碼復用本檔唯一的一份 `decodeHeaderValue`（失敗回退原值），**不在別處重寫 base64 邏輯**。
 *
 * @param headers `Response.headers()`／`allHeaders()` 的結果（可缺）
 * @returns       解碼後的文案；無該頭時 `undefined`
 */
export function decodeErrorHeaderMessage(headers: Record<string, string> | undefined): string | undefined {
  const raw = headers?.['x-toto-error-message'];
  return raw ? decodeHeaderValue(raw) : undefined;
}

function safeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return raw.split(/[?#]/, 1)[0];
  }
}

// ============================================================================
// 頁面 → Hub 註冊表
// ============================================================================

const hubs = new WeakMap<Page, ResponseHub>();

/** 依頁面取得已掛載的全局響應中心（未掛載回 undefined）。 */
export function getResponseHub(page: Page): ResponseHub | undefined {
  return hubs.get(page);
}

/** 匹配判斷（含 only2xx 過濾）。 */
function matches(entry: BufferedResponse, urlPattern: string, only2xx: boolean | undefined): boolean {
  return entry.response.url().includes(urlPattern) && (!only2xx || (entry.status >= 200 && entry.status < 300));
}

// ============================================================================
// 掛載
// ============================================================================

/**
 * 掛載全局響應中心（每頁一個；重複掛載回傳既存實例）。
 *
 * 若頁面已有 hub 且本次要求 collectOptions，則原位升級（不動既有緩衝/日誌/錯誤）。
 */
export function attachResponseHub(options: AttachResponseHubOptions): ResponseHub {
  const runtime = getRuntime();
  if (options.autoLogDir || options.fullBodies) {
    throw new Error('[response-hub] 直接網絡落盤已關閉；請透過 runtime.onEvidence 處理獲准的證據');
  }
  const existing = hubs.get(options.page);
  if (existing) {
    if (options.collectOptions) existing.enableOptionCollection({ outputRoot: options.outputRoot });
    return existing;
  }

  const { page, bufferSize = 200, detectBusinessErrors = true, onError } = options;

  // 三維歸屬預設：業務/run 由執行器注入的環境變量提供（裸跑 fallback 'unspecified'）；account/pageName 由 setAccount/setPage 標記
  const envBiz = 'unspecified';
  const envRun = runtime.identity;

  let currentAccount = 'unknown';
  let currentPage = 'unknown';
  let removed = false;
  let monitor: OptionMonitor | null = null;

  const buffer: BufferedResponse[] = [];
  const log: RequestLogEntry[] = [];
  const errors: RequestErrorEntry[] = [];
  const subscribers = new Set<(r: Response, ts: number) => void>();
  // 時間只供診斷；因毫秒時間戳可相同，重查隔離使用單調序號。
  const requestStarts = new WeakMap<PlaywrightRequest, { ts: number; seq: number }>();
  let latestRequestSequence = 0;
  // 授權快照（x-toto-granted-permissions 響應頭解碼結果；有界，沿用 buffer 的 200 上限思想）
  const grantedSnapshots: { url: string; ts: number; granted: GrantedPermissions }[] = [];

  function pushBuffer(entry: BufferedResponse): void {
    buffer.push(entry);
    if (buffer.length > bufferSize) buffer.shift();
  }

  function pushGrantedSnapshot(url: string, ts: number, granted: GrantedPermissions): void {
    grantedSnapshots.push({ url, ts, granted });
    if (grantedSnapshots.length > bufferSize) grantedSnapshots.shift();
  }

  /** 旁路監聽：任何解析失敗僅記錄，不得影響測試主流程。 */
  async function handleResponse(response: Response): Promise<void> {
    if (removed) return;
    try {
      const req = response.request();
      const reqType = req.resourceType();
      if (reqType !== 'xhr' && reqType !== 'fetch') return; // 只處理資料請求

      const url = req.url();
      const method = req.method();
      const status = response.status();
      const ts = Date.now();
      const requestStart = requestStarts.get(req);
      const requestTs = requestStart?.ts;
      const requestSeq = requestStart?.seq;
      const durationMs = requestTs !== undefined ? ts - requestTs : undefined;

      const headers = await response.allHeaders().catch(() => ({} as Record<string, string>));
      const contentType = headers['content-type'];
      const requestId = headers['request-id'] || headers['x-toto-request-id'];

      // ── 授權快照（x-toto-granted-permissions：URL 編碼的 JSON {features:{...}, roles:{...}}）──
      let grantedPermissions: GrantedPermissions | undefined;
      const rawPermissions = headers['x-toto-granted-permissions'];
      if (rawPermissions) {
        try {
          grantedPermissions = JSON.parse(decodeURIComponent(rawPermissions));
          pushGrantedSnapshot(url, ts, grantedPermissions);
        } catch {
          // 授權頭解碼失敗 → 靜默跳過（不中斷；僅無快照可歸因）
        }
      }

      // 只有顯式啟用業務失敗檢測時才解析 body；默认 host 可以只監聽狀態與授權頭。
      let bodyParsed: unknown;
      if (detectBusinessErrors) {
        try {
          bodyParsed = await response.json();
        } catch {
          bodyParsed = undefined;
        }
      }

      // ── 完整請求日誌 + 緩衝 ──
      const entry: BufferedResponse = { response, ts, requestTs, requestSeq, url, method, status };
      const logEntry: RequestLogEntry = {
        ts, requestTs, durationMs, url: safeUrl(url), method, status,
        account: currentAccount, pageName: currentPage, biz: envBiz, run: envRun,
        contentType, requestId,
        grantedPermissions,
      };
      log.push(logEntry);
      pushBuffer(entry);

      // ── 異常收集（唯一來源；option-collector 不再重複）──
      if (status >= 400) {
        const err: RequestErrorEntry = {
          ts, url: safeUrl(url), method, status, account: currentAccount, pageName: currentPage,
          biz: envBiz, run: envRun,
          errorHeaders: pickDiagnosticHeaders(headers),
          errorCallStack: headers['x-toto-error-call-stack'] ? decodeHeaderValue(headers['x-toto-error-call-stack']) : undefined,
          errorMessage: headers['x-toto-error-message'] ? decodeHeaderValue(headers['x-toto-error-message']) : undefined,
        };
        errors.push(err);
        console.error(`[response-hub] 捕獲 HTTP 異常 (status=${status})`);
        onError?.(err);
      }
      // 業務失敗（任何 status，body 可解析）→ 與 4xx 診斷分開第二條。
      // 判定契約與 summarizeBusinessFailures 一致：success=false / successCount+domainResults / classifiedMessages（真實批量響應無 success 字段）
      if (
        detectBusinessErrors &&
        bodyParsed !== undefined && bodyParsed !== null &&
        typeof bodyParsed === 'object'
      ) {
        const failures = summarizeBusinessFailures(bodyParsed);
        const isBizFailed = failures.length > 0 || (bodyParsed as { success?: unknown }).success === false;
        if (isBizFailed) {
          const err: RequestErrorEntry = {
            ts, url: safeUrl(url), method, status, account: currentAccount, pageName: currentPage,
            biz: envBiz, run: envRun,
          };
          errors.push(err);
          console.error('[response-hub] 捕獲業務失敗響應');
          onError?.(err);
        }
      }

      // ── 通知訂閱者（waitForResponse）──
      if (subscribers.size) {
        for (const sub of [...subscribers]) {
          try {
            sub(response, ts);
          } catch {
            // 單個訂閱者失敗不影響其他
          }
        }
      }
    } catch (e) {
      console.error('[response-hub] 處理響應失敗');
    }
  }

  /** 請求監聽：只記錄發出時間（純計時、不攔截）。 */
  function onRequest(req: PlaywrightRequest): void {
    latestRequestSequence += 1;
    requestStarts.set(req, { ts: Date.now(), seq: latestRequestSequence });
  }

  page.on('request', onRequest);
  page.on('response', handleResponse);

  /** 雙模式等待：先查緩衝（ts >= 呼叫時刻，排除舊響應），再訂閱新到達。 */
  function waitForResponseImpl(urlPattern: string, timeoutMs: number, only2xx: boolean | undefined): Promise<Response> {
    const startMs = Date.now();
    const findRecent = () =>
      buffer.find((b) => b.ts >= startMs && matches(b, urlPattern, only2xx)) ?? null;

    const hit = findRecent();
    if (hit) return Promise.resolve(hit.response);

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onMatch = (r: Response, ts: number) => {
        if (settled || ts < startMs) return;
        if (!r.url().includes(urlPattern)) return;
        if (only2xx && (r.status() < 200 || r.status() >= 300)) return;
        settled = true;
        cleanup();
        resolve(r);
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        subscribers.delete(onMatch);
      };

      subscribers.add(onMatch);
      // 訂閱後再掃一次（防「訂閱註冊」與「響應到達」之間的競態）
      const hit2 = findRecent();
      if (hit2) {
        onMatch(hit2.response, hit2.ts);
        return;
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`response-hub 逾時：${timeoutMs}ms 內未捕獲響應（urlPattern: ${urlPattern}）`));
      }, timeoutMs);
    });
  }

  const hub: ResponseHub = {
    waitForResponse: (opts) => waitForResponseImpl(opts.urlPattern, opts.timeoutMs ?? 15000, opts.only2xx),
    waitForResponseSafe: async (opts) => {
      try {
        return await waitForResponseImpl(opts.urlPattern, opts.timeoutMs ?? 15000, opts.only2xx);
      } catch {
        return null;
      }
    },
    getErrors: () => [...errors],
    getRequestLog: () => [...log],
    getRecentResponses: ({ urlPattern, limit = 10 } = {}) => {
      const filtered = urlPattern ? buffer.filter((b) => matches(b, urlPattern, false)) : buffer;
      return filtered.slice(-Math.max(1, limit)).reverse();
    },
    getLatestRequestSequence: () => latestRequestSequence,
    enableOptionCollection: ({ outputRoot } = {}) => {
      if (monitor) return;
      // 復用 option-collector（選項收集專責）；由本 hub 對外統一入口。
      monitor = attachOptionMonitor({ page, outputRoot });
    },
    detach: () => {
      removed = true;
      page.removeListener('request', onRequest);
      page.removeListener('response', handleResponse);
      hubs.delete(page);
    },
    getGrantedPermissions: ({ urlPattern } = {}) => {
      if (grantedSnapshots.length === 0) return undefined;
      if (urlPattern) {
        // 由新到舊找 url.includes(urlPattern) 的第一條
        for (let i = grantedSnapshots.length - 1; i >= 0; i--) {
          if (grantedSnapshots[i].url.includes(urlPattern)) {
            return grantedSnapshots[i].granted;
          }
        }
        return undefined;
      }
      // 無 urlPattern → 取最新一條
      return grantedSnapshots[grantedSnapshots.length - 1].granted;
    },
    hasFeature: (featureId, { urlPattern } = {}) => {
      const granted = hub.getGrantedPermissions({ urlPattern });
      if (granted === undefined) return undefined;
      // 快照存在時：features[featureId] !== false（缺省視為 true，與前端 != false 語義一致）
      return granted.features[featureId] !== false;
    },
    setAccount: ({ account }) => {
      currentAccount = account || 'unknown';
      monitor?.setAccount({ account: currentAccount });
    },
    setPage: ({ pageName }) => {
      currentPage = pageName || 'unknown';
      monitor?.setPage({ pageName: currentPage });
    },
    get: (opts) => (monitor ? monitor.get(opts) : { dictionaries: {}, selectableOptions: [], events: [] }),
    dump: (opts) => (monitor ? monitor.dump(opts) : Promise.resolve({ written: [] })),
  };

  hubs.set(page, hub);
  if (options.collectOptions) hub.enableOptionCollection({ outputRoot: options.outputRoot });
  return hub;
}

// ============================================================================
// Hub 感知的 waitForResponse（供 button-handlers / workflow-helpers / wait-helpers / record-locator 統一呼叫）
// ============================================================================

/**
 * 等待匹配響應。有掛載 hub 用 hub 雙模式（緩衝 + 訂閱）；無 hub 回退到 page.waitForResponse（行為不變）。
 * 逾時拋錯（與原 page.waitForResponse 語義一致）。
 */
export async function waitForPageResponse(opts: WaitForPageResponseOptions): Promise<Response> {
  const hub = hubs.get(opts.page);
  if (hub) {
    return hub.waitForResponse({ urlPattern: opts.urlPattern, timeoutMs: opts.timeoutMs, only2xx: opts.only2xx });
  }
  const { page, urlPattern, timeoutMs = 15000, only2xx } = opts;
  return page.waitForResponse(
    (r) => r.url().includes(urlPattern) && (!only2xx || (r.status() >= 200 && r.status() < 300)),
    { timeout: timeoutMs },
  );
}

/** 等待匹配響應（逾時回 null 不拋錯；對應原 page.waitForResponse().catch(() => null)）。 */
export async function waitForPageResponseSafe(opts: WaitForPageResponseOptions): Promise<Response | null> {
  try {
    return await waitForPageResponse(opts);
  } catch {
    return null;
  }
}

// ============================================================================
// 攔截取證（負例斷言用；2026-09-11 skills 沉澱——源自消費端 business-error.ts 7 處家族拷貝收斂）
// ============================================================================

/** 攔截文案條目。批量歸因：recordName=失敗單據/記錄標識（problems[] 攜帶時保留；單筆攔截通常無）。 */
export interface InterceptTextDetail {
  message: string;
  recordName?: string;
}

/** extractInterceptDetails 接受的最小響應形態（Playwright Response 天然滿足；測試可傳 mock）。 */
export interface InterceptResponseLike {
  status(): number;
  headers(): Record<string, string>;
  text(): Promise<string>;
}

/**
 * 從單個響應同步提取攔截文案（雙型態統一；批量歸因保留 recordName、problems 全量非首條）。
 *   - HTTP >=400：響應頭 x-toto-error-message（base64）解碼（decodeHeaderValue，失敗回退原值）；
 *   - HTTP 200+success=false / problems[]：逐條 {message, recordName}；另有頂層 message 時一併收集；
 *   - 非 JSON body：回退原文前 300 字元（biz-trip 範式容錯）。
 * 形態契約與消費端 business-error.extractInterceptTextsFromResponse 一致（後者已改為本函數薄包裝）。
 * 批量歸因的更深語義（classifiedMessages/messagesInfo ERROR/行級失敗）見 summarizeBusinessFailures。
 */
export async function extractInterceptDetails(
  resp: InterceptResponseLike | null | undefined,
): Promise<Array<InterceptTextDetail>> {
  if (!resp) return [];
  const details: Array<InterceptTextDetail> = [];
  const status = resp.status();
  if (status >= 400) {
    const headerMsg = resp.headers()?.['x-toto-error-message'];
    const decoded = headerMsg ? decodeHeaderValue(headerMsg) : '';
    if (decoded) details.push({ message: decoded });
  }
  const bodyText = await resp.text().catch(() => '');
  if (bodyText) {
    try {
      const j = JSON.parse(bodyText) as {
        problems?: Array<{ message?: string; recordName?: string }>;
        success?: boolean;
        message?: string;
      };
      if (Array.isArray(j.problems)) {
        for (const p of j.problems) {
          if (p?.message) {
            details.push({
              message: String(p.message),
              ...(p.recordName ? { recordName: String(p.recordName) } : {}),
            });
          }
        }
      }
      if (j.success === false && j.message) details.push({ message: String(j.message) });
    } catch {
      details.push({ message: bodyText.slice(0, 300) });
    }
  }
  return details.filter((d) => d.message);
}

/** collectInterceptTexts 選項 */
export interface CollectInterceptTextsOptions {
  /** 目標頁（hub 未掛載時回退 page.waitForResponse，行為不變） */
  page: Page;
  /** URL 匹配子串（如 'save'、'txjsmx-ywlx/get'） */
  urlPattern: string;
  /** 逾時（毫秒，預設 15000） */
  timeoutMs?: number;
}

/**
 * 攔截取證一體化（推薦入口）：等待匹配響應（hub 雙模式：先查緩衝池再訂閱新到達——
 * helper 與外層可重複查詢同一記錄，無 page.waitForResponse 的單次消費衝突）
 * → extractInterceptDetails 提取。逾時（請求未發出/未匹配）回空陣列——
 * 呼叫方以 length===0 斷言「未攔截」，與差異鎖定負例語義對齊。
 *
 * 替代裸 page.waitForResponse 取證（三坑實證：①helper 消費後外層重複等待掛起；
 * ②HTTP 400 拋「非 2xx」需 allowNonOk 特殊處理；③400/200 雙型態每處手寫分支）。
 */
export async function collectInterceptTexts(opts: CollectInterceptTextsOptions): Promise<Array<InterceptTextDetail>> {
  const resp = await waitForPageResponseSafe({
    page: opts.page,
    urlPattern: opts.urlPattern,
    timeoutMs: opts.timeoutMs,
  });
  return extractInterceptDetails(resp);
}
