/**
 * 等待輔助純函數庫
 *
 * 提供 loading 遮罩等待、網路請求閒置等待等通用等待邏輯。
 * 從 testScripts/helpers/loading.ts 遷移並擴展。
 *
 * 四大鐵律-等待鐵律：本模組是唯一允許自定義等待邏輯的地方，
 * 其他模組禁止自行實現等待，統一調用此處的函數。
 * 四大鐵律-Options Object 鐵律：所有函數使用單一 options object 入參。
 */
import { Page, Locator } from '@playwright/test';
import { waitForPageResponseSafe } from './response-hub';
import { pollUntil } from '../../shared/runtime';

/**
 * loading 遮罩 selector（可被外部覆寫）。
 *
 * 預設偵測 Toto 平台常見 loading 元素：
 *   .vxe-loading / .el-loading-mask / [class*="loading"]
 * 若某業務/平台使用不同 loading 元素（如自訂 class / 其他 UI 庫），
 * 可在呼叫端以 options.loadingSelector 覆寫，或在 spec 全局覆寫本常數。
 */
export const DEFAULT_LOADING_SELECTOR = '.vxe-loading, .el-loading-mask, [class*="loading"]';

/** waitLoadingGone 入參 */
export interface WaitLoadingGoneOptions {
  page: Page;
  timeoutMs?: number;
  /** 覆寫 loading 遮罩 selector（缺省用 DEFAULT_LOADING_SELECTOR）。 */
  loadingSelector?: string;
}

/** waitForLocatorState 入參（「先等再判」的選擇型判別：回傳是否達標，不 throw） */
export interface WaitForLocatorStateOptions {
  locator: Locator;
  /** 等待的狀態（預設 visible） */
  state?: 'attached' | 'visible';
  /** 最長時限（ms） */
  timeoutMs?: number;
}

/**
 * 等待 locator 達到指定狀態，回傳是否達標（不 throw）。
 *
 * 用於「count() 即時判別」的替代：顯示/隱藏切換或延遲掛載期間，count() 會給出
 * 暫時性的 0，導致誤判（如誤切 fallback 目標）。先 waitFor 確認（達標即提前返回，
 * 未達標吃滿 timeout）再作選擇型判別。
 *
 * 四大鐵律-等待鐵律：等待邏輯統一收斂於本模組。
 */
export async function waitForLocatorState(options: WaitForLocatorStateOptions): Promise<boolean> {
  const { locator, state = 'visible', timeoutMs = 2000 } = options;
  const reached = await pollUntil({
    condition: async () => {
      const count = await locator.count().catch(() => 0);
      if (state === 'attached') return count > 0;
      return count > 0 && await locator.isVisible().catch(() => false);
    },
    timeoutMs,
    intervalMs: 50,
    description: `locator ${state}`,
  });
  return reached === true;
}

// ============================================================================
// 疊層前置檢查（殘留全屏彈窗快速失敗）
// ============================================================================

/**
 * 全屏彈窗疊層 selector（toto `.el-dialog__wrapper.page-edit`）。
 *
 * toto 以同一 class 承載三類全屏層：整頁式彈窗處理頁（頁面本身在 wrapper 內，屬**祖先**，正常）、
 * 行內 CellInputDialog（append-to-body 的疊層）、業務規則攔截的錯誤對話框（疊層）。
 * 前兩者之外若還有「可見 + 非目標祖先」的 wrapper 存在，就是**殘留疊層**：
 * Playwright 的 click 需要目標在點擊座標上收得到指標事件，殘留疊層會一路重試到 actionTimeout
 * （實測 15s×N 連鎖：`<div class="el-dialog__wrapper page-edit">…</div> intercepts pointer events`）。
 */
export const PAGE_EDIT_OVERLAY_SELECTOR = '.el-dialog__wrapper.page-edit';

/** assertNoBlockingOverlay 入參 */
export interface AssertNoBlockingOverlayOptions {
  /** 將要點擊/填寫的目標 Locator */
  locator: Locator;
  /** 疊層 selector 覆寫（缺省 PAGE_EDIT_OVERLAY_SELECTOR） */
  overlaySelector?: string;
  /** 失敗訊息中的場景描述（如「點擊保存並提交」），便於定位是哪一步被攔截 */
  action?: string;
}

/**
 * 疊層前置檢查：目標在點擊座標上是否被「可見且非其祖先」的全屏彈窗疊層覆蓋。
 *
 * 命中 → 立即拋出含覆蓋層資訊與處理指引的錯誤（把 15s×N 的 click 重試連鎖壓成一次可讀失敗）；
 * 未命中 / 無法判定（目標不可視、座標不在視口、locator 不唯一等）→ **靜默放行**（fail-safe：
 * 寧可交給 Playwright 原邏輯，也不誤報而擋掉正常點擊）。
 *
 * 判準與 Playwright 自身 hit-test 一致：取目標中心點做 `document.elementFromPoint`，
 * 命中元素落在疊層 wrapper 內即視為遮擋；目標自身的子孫（如 label 內層 span）不算遮擋。
 *
 * 用途：殘留疊層是**應用側**狀態（上一次失敗提交的錯誤對話框 / 未關的行內 CellInputDialog），
 * 修不了也吞不掉——正解是快速失敗＋提示先關閉該彈窗；負例取證則另起新會話（拆段）。
 */
export async function assertNoBlockingOverlay(options: AssertNoBlockingOverlayOptions): Promise<void> {
  const { locator, overlaySelector = PAGE_EDIT_OVERLAY_SELECTOR, action } = options;

  const hit = await locator
    .evaluate((el, sel) => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null; // 無尺寸 → 交由 Playwright 處理
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null; // 未在視口 → 交給滾動後的原邏輯
      // ⚠️ Shadow DOM 必須逐層下鑽：`document.elementFromPoint` 對 shadow 內容會 **retarget 到 host**，
      //    wujie 微前端內容全在宿主文件的 open shadow root 內，若不下鑽則命中的永遠是「包含目標的 host」
      //    → 檢查形同虛設（永遠放行）。下鑽用 shadowRoot.elementFromPoint，與 Playwright 自身的
      //    shadow-piercing 定位一致。
      let top: Element | null = document.elementFromPoint(x, y);
      for (let depth = 0; top && top.shadowRoot && depth < 20; depth++) {
        const inner = top.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === top) break;
        top = inner;
      }
      if (!top) return null;
      if (el.contains(top) || top.contains(el)) return null; // 目標自身/子孫（或目標含命中元素）＝未遮擋
      const wrapper = top.closest(sel);
      if (!wrapper) return null; // 遮擋者不是目標疊層（如 el-message-box / 業務 tooltip）→ 不干預
      const header = wrapper.querySelector('.el-dialog__header, .el-dialog__title') as HTMLElement | null;
      const body = wrapper.querySelector('.el-dialog__body') as HTMLElement | null;
      const text = (header?.innerText || body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      return {
        wrapperDesc: `<div class="${wrapper.className}">`,
        wrapperText: text,
        topTag: top.tagName.toLowerCase(),
        topClass: (top.className || '').toString().slice(0, 80),
      };
    }, overlaySelector)
    .catch(() => null);

  if (!hit) return; // fail-safe：判不出來就放行

  const step = action ? `${action}時` : '操作時';
  throw new Error(
    `[overlay-guard] ${step}目標被可見的全屏彈窗疊層覆蓋——Playwright click 需目標收得到指標事件，` +
    `否則會一路重試到 actionTimeout（15s×N 連鎖）。\n` +
    `  目標：${locator.toString()}\n` +
    `  覆蓋層：${hit.wrapperDesc}${hit.wrapperText ? ` 內容摘要：「${hit.wrapperText}」` : ''}` +
    `（命中點為 <${hit.topTag}${hit.topClass ? ` class="${hit.topClass}"` : ''}>）\n` +
    `  成因：殘留疊層＝應用側狀態，常見於 ①上一次業務規則攔截的錯誤對話框未關 ②行內 CellInputDialog 未關` +
    ` ③上一層彈窗頁未正常關閉。\n` +
    `  處理指引：正向流程先確認/關閉該彈窗再重試（勿盲目加大超時）；負例取證則本段取證即止、` +
    `後續步驟另起新會話（withPhase 拆段；見 docs/playwright-agent-guide.md §I2）。`,
  );
}

/** waitAllRequestsIdle 入參 */
export interface WaitAllRequestsIdleOptions {
  page: Page;
  idleMs?: number;
  timeoutMs?: number;
}

/** waitAfterClick 入參 */
export interface WaitAfterClickOptions {
  page: Page;
  apiPromise?: Promise<unknown> | null;
  apiPattern?: string;
}

/**
 * 等待 loading 遮罩消失。
 *
 * 偵測 .vxe-loading / .el-loading-mask / [class*="loading"] 元素，
 * 等待其寬高為 0 或 display:none，或完全不存在。
 * 超時不阻斷（catch 忽略）。
 *
 * @param options page + timeoutMs
 */
export async function waitLoadingGone(options: WaitLoadingGoneOptions): Promise<void> {
  const { page, timeoutMs = 10000, loadingSelector = DEFAULT_LOADING_SELECTOR } = options;
  await pollUntil({
    condition: async () => page.locator(loadingSelector).evaluateAll((elements) => elements.every((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width === 0 || rect.height === 0 || getComputedStyle(element).display === 'none';
    })).catch(() => true),
    timeoutMs,
    intervalMs: 100,
    description: 'loading 遮罩消失',
  });
}

/**
 * 等待所有網路請求閒置。
 *
 * 等待指定時間內無新網路請求發出，確認頁面操作完成後的 API 響應都已到達。
 * 適用於點擊提交後，除了 waitForResponse 指定的 API 外，可能還有其他後續請求。
 *
 * @param options page + idleMs + timeoutMs
 */
export async function waitAllRequestsIdle(options: WaitAllRequestsIdleOptions): Promise<void> {
  const { page, idleMs = 500, timeoutMs = 15000 } = options;
  const start = Date.now();
  let lastRequestTime = start;
  const onReq = () => { lastRequestTime = Date.now(); };
  page.on('request', onReq);

  try {
    await pollUntil({
      condition: () => Date.now() - lastRequestTime >= idleMs,
      timeoutMs,
      intervalMs: 100,
      description: '網絡請求閒置',
    });
  } finally {
    page.removeListener('request', onReq);
  }
}

/**
 * 點擊後的標準等待組合。
 *
 * 按優先級依次等待：loading 消失 → 指定 API 響應（可選）→ 網路閒置。
 * 由 clickButton / clickAndWaitForApi 等函數內部調用。
 *
 * @param options page + apiPromise + apiPattern
 */
export async function waitAfterClick(options: WaitAfterClickOptions): Promise<void> {
  const { page, apiPromise = null, apiPattern } = options;

  // 1. 等待 loading 消失
  await waitLoadingGone({ page });

  // 2. 等待指定 API（如傳入）
  if (apiPromise) {
    await apiPromise;
  } else if (apiPattern) {
    // API 未觸發不阻斷（可能是前端攔截）
    await waitForPageResponseSafe({ page, urlPattern: apiPattern, timeoutMs: 15000 });
  }

  // 3. 再次確認 loading 已消失
  await waitLoadingGone({ page });

  // 4. 等待網路閒置（短暫）
  await waitAllRequestsIdle({ page, idleMs: 300, timeoutMs: 5000 });
}

/** waitForDomPageStable 入參 */
export interface WaitForDomPageStableOptions {
  /** Playwright Page 實例 */
  page: Page;
  /** 目標頁面根 id（data-page-id 對應的容器 id） */
  pageId: string;
  /** 附著等待超時（ms，預設 30000） */
  attachTimeoutMs?: number;
  /** 穩定輪詢上限（ms，預設 20000） */
  stableTimeoutMs?: number;
  /** 輪詢間隔（ms，預設 500） */
  pollIntervalMs?: number;
  /** 判定穩定所需連續可見次數（預設 2，防重掛載空窗） */
  stableCount?: number;
}

/**
 * 等待 DOM 頁面根掛載並穩定（2026-09-08 20107 探索實證沉澱）。
 *
 * wujie 微前端首次從菜單打開頁面時，頁面根容器有 ~4s 的「晚到＋閃斷」窗口
 * （diag 實證 t+2s count=0 → t+4s count=1 穩定）；`waitLoadingGone` 與
 * `waitAllRequestsIdle` 均蓋不住該窗口，純 `locator.count()` 類驗證會全樹誤報。
 *
 * 行為：①等 root attached（attachTimeoutMs 兜底）②每 pollIntervalMs 查一次可見性，
 * 連續 stableCount 次可見即判定穩定。超時不拋錯（放行交給調用方自身驗證報偏差）。
 *
 * 典型調用方：gotoMenu 的可選 pageId 參數（首次打開菜單頁時穩定等待）。
 */
export async function waitForDomPageStable(options: WaitForDomPageStableOptions): Promise<void> {
  const { page, pageId, attachTimeoutMs = 30_000, stableTimeoutMs = 20_000, pollIntervalMs = 500, stableCount = 2 } = options;
  const root = page.locator(`[id="${pageId}"]`);
  let stable = 0;
  await pollUntil({
    condition: async () => {
      const count = await root.count().catch(() => 0);
      if (count === 0) return undefined;
      const visible = await root.isVisible().catch(() => false);
      stable = visible ? stable + 1 : 0;
      return stable >= stableCount;
    },
    timeoutMs: attachTimeoutMs + stableTimeoutMs,
    intervalMs: pollIntervalMs,
    description: `DOM page ${pageId} 穩定`,
  });
}
