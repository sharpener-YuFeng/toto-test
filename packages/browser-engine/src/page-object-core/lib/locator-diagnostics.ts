/**
 * 定位診斷工具（DOM 快照 dump、錯誤日誌、定位驗證）
 *
 * 從 locator.ts 拆分：I/O 操作（寫 HTML 快照到磁盤）與純定位邏輯分離。
 *
 * 提供：
 *   - dumpDomSnapshot：統一 DOM 快照 dump 方法
 *   - logLocatorError：記錄定位錯誤（同步 push 到 pendingSnapshots）
 *   - flushLocatorSnapshots：異步 flush 所有待收集的 HTML 快照
 *   - validateLocator：定位驗證輔助（檢查元素數量，不符合則 log 錯誤）
 */
import { Locator } from '@playwright/test';
import * as path from 'node:path';
import { emitEvidence, emitRequiredEvidence, getRuntime, resolveRuntimePath } from '../../shared/runtime';

// ============================================================================
// 定位錯誤處理工具
// ============================================================================

/**
 * 定位錯誤信息結構
 */
export interface LocatorErrorInfo {
  level: string;        // 定位層級（如 'L2:DomPage', 'L3:Panel', 'L4:FormItem'）
  selector: string;     // 使用的 CSS selector
  parentSelector?: string; // 上層 selector（如有）
  count: number;        // 找到的元素數量（0=找不到, >1=多個）
  expected?: string;    // 預期描述（如 'exactly 1', 'at least 1'）
}

/** logLocatorError 選項 */
export interface LogLocatorErrorOptions {
  /** 錯誤信息 */
  info: LocatorErrorInfo;
  /** 上層 Locator（用於收集 HTML 快照） */
  parentLocator?: Locator;
}

/** validateLocator 選項 */
export interface ValidateLocatorOptions {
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
}

/**
 * 快照計數器（生成唯一文件名）
 */
let snapshotCounter = 0;

/**
 * 快照輸出目錄（相對於項目根目錄）
 */
const SNAPSHOT_DIR = 'test-results/locator-snapshots';

/**
 * 定位錯誤日誌快照（異步收集 DOM HTML，dump 到文件）
 */
const pendingSnapshots: Array<() => Promise<unknown>> = [];

/**
 * 統一 DOM 快照 dump 方法（異步收集 DOM HTML，dump 到文件）。
 *
 * 共用場景：
 *   - logLocatorError：定位失敗時 dump 上層容器 DOM
 *   - 輸入組件（fillTree / fillSelect / fillRadio 等）：選擇/輸入失敗時 dump 組件 DOM
 *
 * ⚠️ 本函數**不對外導出**（index.ts 第三層：內部實現），且定位失敗自動產出的快照
 * 一律落 `test-results/locator-snapshots/`。**探索／編寫期想主動 dump 某個元素**
 * 請用對外統一入口 captureSnapshot（lib/capture-snapshot.ts，整頁截圖＋元素級 dump，
 * 落 `testScripts/.temp/snapshots/`），不要自寫 page.evaluate / page.screenshot 診斷。
 *
 * 鏈路溯源策略：
 *   1. locator 存在 → 直接 dump innerHTML
 *   2. locator 不存在 → 解析 selector 鏈，沿鏈由外往內找「最近真實存在的一層」dump
 *   3. 全鏈不存在 → fallback 主文檔 outerHTML（截斷）
 *
 * @param locator   要 dump 的 Locator（組件本身或上層容器）
 * @param context   上下文標籤（如 'fillTree'、'L3:Panel'），用於檔名和 HTML 標題
 * @param info      可選附加診斷信息（selector / count / expected），寫入 HTML 元數據
 */
export async function dumpDomSnapshot(
  locator: Locator,
  context: string,
  info?: {
    selector?: string;
    count?: number;
    expected?: string;
    /** 輸出目錄覆寫（缺省 test-results/locator-snapshots） */
    dir?: string;
    /** 檔名主體覆寫（不含 .html；缺省 dom-snapshot-NNN-<context>） */
    filename?: string;
  },
): Promise<string> {
  const idx = ++snapshotCounter;
  let html = '<failed to capture>';
  let snappedAt = '';
  try {
    const page = locator.page();

      // 1) locator 存在 → 直接 dump
      if ((await locator.count()) > 0) {
        html = await locator.innerHTML({ timeout: 3000 });
        snappedAt = `locator (count=${await locator.count()})`;
      } else {
        // 2) 解析 selector 鏈，沿鏈找最近存在層
        const desc = locator.toString();
        const chain: string[] = [];
        const re = /locator\('((?:\\.|[^'\\])*)'\)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(desc))) {
          chain.push(m[1].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
        }

        if (chain.length) {
          const found = await page.evaluate((selChain) => {
            const findBySel = (root: Document | ShadowRoot, sel: string): Element[] => {
              const out: Element[] = [];
              for (const el of Array.from(root.querySelectorAll(sel))) out.push(el);
              for (const el of Array.from(root.querySelectorAll('*'))) {
                const sr = (el as HTMLElement).shadowRoot;
                if (sr) out.push(...findBySel(sr, sel));
              }
              return out;
            };
            for (let i = 0; i < selChain.length; i++) {
              const els = findBySel(document, selChain[i]);
              if (els.length > 0) {
                return {
                  idx: i,
                  sel: selChain[i],
                  count: els.length,
                  outer: els.length <= 20 ? els[0].outerHTML : '',
                };
              }
            }
            return { idx: -1, sel: '', count: 0, outer: '' };
          }, chain);

          if (found.idx >= 0) {
            snappedAt = `chain[${found.idx}] "${found.sel}" (count=${found.count})`;
            html = found.outer
              ? found.outer
              : `<chain[${found.idx}] "${found.sel}" 匹配 ${found.count} 個元素（過多不 dump outerHTML）>`;
          }
        }

        // 3) 全鏈不存在 → fallback 主文檔
        if (!snappedAt) {
          html = await page.evaluate(() => document.documentElement.outerHTML.slice(0, 200_000));
          snappedAt = 'main document（全鏈皆不存在，fallback）';
        }
      }
  } catch {
    // Snapshot capture is best-effort; a configured evidence sink failure below is not.
  }

  const safeContext = context.replace(/[:/\\]/g, '_');
  const filename = info?.filename ?? `dom-snapshot-${String(idx).padStart(3, '0')}-${safeContext}`;
  const content = snapshotHtml({ html, context, snappedAt, info });
  const result = await emitEvidence({
    kind: 'diagnostic',
    name: `locator-snapshots/${filename}.html`,
    mimeType: 'text/html; charset=utf-8',
    content,
    metadata: { context, snappedAt, selector: info?.selector, count: info?.count, expected: info?.expected },
  });
  return result?.reference ?? '';
}

/** writeSnapshotHtmlFile 入參 */
export interface WriteSnapshotHtmlFileOptions {
  /** 要寫入的 HTML 內容（未轉義的原始 HTML 字串） */
  html: string;
  /** 上下文標籤（標題 / 缺省檔名用） */
  context: string;
  /** 快照來源描述（寫入 HTML 元數據，如 'locator (count=1)'） */
  snappedAt: string;
  /** 輸出目錄（缺省 test-results/locator-snapshots） */
  dir?: string;
  /** 檔名主體（不含 .html；缺省 dom-snapshot-NNN-<context>） */
  filename?: string;
  /** 附加診斷信息（selector / count / expected） */
  info?: { selector?: string; count?: number; expected?: string };
}

/**
 * 統一的 HTML 快照寫檔（dumpDomSnapshot 與 captureSnapshot 共用的**唯一**寫檔出口）。
 *
 * 同一份包裝格式：`<title>` / 元數據（selector / count / snappedAt）/ `<pre>` 轉義內容，
 * 上限 300KB，寫入後回傳絕對路徑供呼叫方回報。
 */
export async function writeSnapshotHtmlFile(options: WriteSnapshotHtmlFileOptions): Promise<string> {
  const { html, context, snappedAt, dir = SNAPSHOT_DIR, filename, info } = options;
  const safeContext = context.replace(/[:/\\]/g, '_');
  const name = filename ?? `dom-snapshot-${String(++snapshotCounter).padStart(3, '0')}-${safeContext}`;
  const runtime = getRuntime();
  const resolvedDir = resolveRuntimePath(runtime.outputDirectory, dir);
  const logicalDir = path.relative(runtime.outputDirectory, resolvedDir).split(path.sep).join('/');
  const logicalName = [logicalDir, `${name}.html`].filter(Boolean).join('/');
  const content = snapshotHtml({ html, context, snappedAt, info });
  const result = await emitRequiredEvidence({
    kind: 'dom',
    name: logicalName,
    mimeType: 'text/html; charset=utf-8',
    content,
    metadata: { context, snappedAt, selector: info?.selector, count: info?.count, expected: info?.expected },
  });
  return result?.reference ?? `evidence:${runtime.identity}/${logicalName}`;
}

function snapshotHtml(options: WriteSnapshotHtmlFileOptions): string {
  const { html, context, snappedAt, info } = options;
  const selectorLine = info?.selector
    ? `<p><b>Selector:</b> ${info.selector}</p>`
    : '';
  const countLine = info?.count != null
    ? `<p><b>Count:</b> ${info.count} (expected: ${info.expected ?? 'at least 1'})</p>`
    : '';

  const content = [
    '<!DOCTYPE html>',
    '<html><head><meta charset="utf-8">',
    `<title>DOM Snapshot [${context}]</title>`,
    '<style>pre{white-space:pre-wrap;word-break:break-all;font-family:monospace;font-size:12px;}</style>',
    '</head><body>',
    `<h3>DOM Snapshot [${context}]</h3>`,
    selectorLine,
    countLine,
    `<p><b>Snapped At:</b> ${snappedAt || 'unknown'}</p>`,
    '<pre>',
    html.slice(0, 300_000).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    '</pre></body></html>',
  ].join('\n');

  return content;
}

/**
 * 記錄定位錯誤（同步），push 到 pendingSnapshots 隊列。
 * validateLocator 在 logLocatorError 之後會立即 flush，無需調用方管理。
 */
export function logLocatorError(options: LogLocatorErrorOptions): void {
  const { info, parentLocator } = options;
  const prefix = `[Locator:${info.level}]`;
  const msg = info.count === 0
    ? `${prefix} 找不到元素 | selector="${info.selector}" | count=0 | expected=${info.expected ?? 'at least 1'}`
    : `${prefix} 找到 ${info.count} 個元素（預期 1 個）| selector="${info.selector}" | count=${info.count}`;

  console.error(msg);

  // 記錄待收集的 HTML 快照（dump 到文件，避免控制台輸出過大）。
  if (parentLocator) {
    pendingSnapshots.push(() => dumpDomSnapshot(parentLocator, info.level, {
      selector: info.selector,
      count: info.count,
      expected: info.expected,
    }));
  }
}

/**
 * 異步 flush 所有待收集的 HTML 快照（在定位鏈完成後調用）。
 */
export async function flushLocatorSnapshots(): Promise<void> {
  while (pendingSnapshots.length > 0) {
    const task = pendingSnapshots.shift()!;
    await task();
  }
}

/**
 * 定位驗證輔助：檢查 locator 的元素數量，不符合則 log 錯誤。
 */
export async function validateLocator(options: ValidateLocatorOptions): Promise<void> {
  const { locator, level, selector, parentLocator, exact: exactOpt } = options;
  const count = await locator.count();
  const exact = exactOpt ?? true;

  if (count === 0) {
    logLocatorError({ info: { level, selector, count: 0, expected: exact ? 'exactly 1' : 'at least 1' }, parentLocator });
    await flushLocatorSnapshots(); // 有異常立即 flush，不用調用方管理
    throw new Error(`[Locator:${level}] 找不到元素（selector=${selector}）`);
  } else if (exact && count > 1) {
    logLocatorError({ info: { level, selector, count, expected: 'exactly 1' }, parentLocator });
    await flushLocatorSnapshots(); // 有異常立即 flush，不用調用方管理
    throw new Error(`[Locator:${level}] 預期唯一元素，實際找到 ${count} 個（selector=${selector}）`);
  }
}
