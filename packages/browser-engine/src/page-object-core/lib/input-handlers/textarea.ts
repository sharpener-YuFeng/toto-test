/**
 * 文字區域 (textarea)
 */
import { Locator } from '@playwright/test';
import type { FillSource } from '../types';
import { assertNoBlockingOverlay, waitForLocatorState } from '../wait-helpers';

/** 行內 CellInputDialog 偵測超時（ms）。CI 慢渲染下彈窗掛載可能超過 1s；超窗靜默 fallback
 *  會讓彈窗遲到攔截後續點擊且值未回寫，故不可壓得過短。 */
const CELL_DIALOG_PROBE_MS = 3000;

/** CellInputDialog 內 textarea 可見等待（ms） */
const CELL_DIALOG_TEXTAREA_MS = 5000;

/** CellInputDialog 關閉等待（ms） */
const CELL_DIALOG_CLOSE_MS = 5000;

export interface FillTextareaOptions {
  locator: Locator;
  value: string;
  /**
   * 填寫來源（L4 容器語義，沿鏈路由 fillForm / fillTable 傳入）：
   * - `'formItem'`：表單項欄位——**不執行** CellInputDialog 偵測
   * - `'tableCell'`：表格行內 cell 欄位——執行 CellInputDialog 偵測
   * - 缺省：未知來源 → DOM 兜底判別（ancestor `.vxe-table / .el-table / .form-list.table`），
   *   判別不出來則維持偵測（不靜默丟失行內彈窗處理）
   */
  source?: FillSource;
}

/** 元素自體資訊（一次 evaluate 取得） */
interface SelfInfo {
  /** 組件本體是否即可填元素（textarea / input / contenteditable） */
  fillable: boolean;
  /** 是否位於表格容器內（行內） */
  inTable: boolean;
}

/**
 * 讀取組件本體資訊。
 *
 * ⚠️ 以 `tagName` 字串比較判別，不用 `el instanceof HTMLTextAreaElement`：
 * 舊實現用 instanceof，在 wujie 微前端內容環境下會誤判 false（實測 log：表單項「備註」textarea
 * 因此多空等一次內層 textarea 的 attached 等待 2s）。判別失敗回傳 null，交由調用方走保守路徑。
 */
async function readSelfInfo(locator: Locator): Promise<SelfInfo | null> {
  return locator
    .evaluate((el) => {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const inTable = !!(el.closest && el.closest('.vxe-table, .el-table, .form-list.table'));
      return {
        fillable: tag === 'textarea' || tag === 'input' || (el as HTMLElement).isContentEditable === true,
        inTable,
      };
    })
    .catch(() => null);
}

/**
 * 是否需要執行行內 CellInputDialog 偵測。
 *
 * 顯式來源優先（調用端知道自己在填表單項還是行內 cell）；未提供時以 DOM 兜底；
 * 兩者皆無（evaluate 失敗）→ true（維持舊行為，寧可慢不可漏）。
 */
function needCellDialogProbe(source: FillSource | undefined, info: SelfInfo | null): boolean {
  if (source) return source === 'tableCell';
  if (info) return info.inTable;
  return true;
}

/**
 * 填寫文字區域。
 *
 * 【toto-ff 行內 textarea 彈窗編輯】vxe 表格行編輯態下，帶
 * `@click.native="showCellInputDialog(...)"` 的 textarea 欄位（如下游單明細「批示文件編號及說明」，
 * 見 TxjsmxYwlx.vue / BaseTableMix.js showCellInputDialog），點擊後不打開行內輸入，而是彈出
 * CellInputDialog（.el-dialog__wrapper.page-edit，全屏 wrapper 會攔截後續一切點擊）。
 *
 * 流程：
 * ① 行內（source='tableCell'）才偵測：快照可見 wrapper 數 → 點擊 → 等「新增的」wrapper（3s）
 *    → 命中則在彈窗內 textarea 填值 → 點【確認】（contentOns.updateData 回寫 row 欄位）→ 等彈窗關閉。
 * ② 未開彈窗 / 非行內 → 直接填值：組件本體可填則填本體，否則等內層 textarea（延遲掛載）後填。
 *
 * ⚠️ 效能紀錄（2026-09 實測，harness 見 testScripts/.tmp/textarea-fill-verify.spec.ts）：
 *    舊實現對「所有」textarea 無條件跑 ① 的偵測，且以 instanceof 判別本體，表單項欄位
 *    每次填寫空等 3s（彈窗探測）＋ 2s（內層等待）＝ ~5s；本實現降至數十毫秒，
 *    行內彈窗流程與殘留宿主彈窗防護行為不變。
 *
 * @param locator  已定位的 textarea 組件 Locator
 * @param value    填入值
 * @param source   填寫來源（L4 容器語義，缺省＝DOM 兜底判別）
 */
export async function fillTextarea(options: FillTextareaOptions): Promise<void> {
  const { locator, value, source } = options;
  await locator.scrollIntoViewIfNeeded();
  // 疊層前置檢查：被殘留全屏彈窗（.el-dialog__wrapper.page-edit）覆蓋時快速失敗，避免 click 重試到 actionTimeout
  await assertNoBlockingOverlay({ locator, action: '填寫文字區域' });

  const info = await readSelfInfo(locator);
  const probeCellDialog = needCellDialogProbe(source, info);

  // ① 行內 CellInputDialog 偵測（僅行內欄位需要）
  let clicked = false;
  if (probeCellDialog) {
    const page = locator.page();
    // 【誤判防護】先快照點擊前可見的 page-edit wrapper 數量：若本次點擊發生在「已打開的宿主彈窗」內
    // （如彈窗內表格 fillTable 的 editRow 流程），isVisible() 會立即命中宿主彈窗 → 誤填誤關。
    // 判準改為「點擊後可見 wrapper 數量嚴格增加」（CellInputDialog 為 append-to-body 新增 wrapper）。
    const pageEditWrappers = page.locator('.el-dialog__wrapper.page-edit').filter({ visible: true });
    const beforeCount = await pageEditWrappers.count().catch(() => 0);

    await locator.click();
    clicked = true;

    let dialogOpened = false;
    try {
      await pageEditWrappers.nth(beforeCount).waitFor({ state: 'visible', timeout: CELL_DIALOG_PROBE_MS });
      dialogOpened = true;
    } catch {
      // 未開新彈窗（該欄位無 showCellInputDialog），回退直接填值
    }

    if (dialogOpened) {
      await fillCellInputDialog({ cellDialog: pageEditWrappers.nth(beforeCount), value });
      return;
    }
  }

  // ② 直接填值。非行內（表單項）欄位不點擊探測，但仍保留一次點擊以維持原語義
  //   （部分組件於點擊後才掛載內層輸入元素 / 觸發表單項事件）。
  if (!clicked) await locator.click();

  // ⚠️ 內層 textarea 可能延遲掛載（顯示/隱藏切換）：本體可填時直接填本體（不空等），
  //    本體不可填時才先 waitFor 確認內層 textarea 已掛載（未掛載吃滿超時後回退本體）。
  const target = info?.fillable
    ? locator
    : (await waitForLocatorState({ locator: locator.locator('textarea').first(), state: 'attached' })
      ? locator.locator('textarea').first()
      : locator);
  await target.fill('');
  await target.fill(value);
}

/**
 * CellInputDialog 填值流程：彈窗內 textarea 填值 → 點【確認】（contentOns.updateData 回寫 row 欄位）
 * → 等彈窗關閉。
 */
async function fillCellInputDialog(params: { cellDialog: Locator; value: string }): Promise<void> {
  const { cellDialog, value } = params;
  const dialogTextarea = cellDialog.locator('textarea').first();
  await dialogTextarea.waitFor({ state: 'visible', timeout: CELL_DIALOG_TEXTAREA_MS });
  await dialogTextarea.fill('');
  await dialogTextarea.fill(value);
  // 確認按鈕（取消/確認兩顆；確認觸發 updateData 回寫行欄位；繁簡與間隔皆相容）
  const confirmBtn = cellDialog
    .locator('button')
    .filter({ hasText: /確\s*認|确\s*认|確\s*定|确\s*定/ })
    .last();
  if ((await confirmBtn.count()) === 0) {
    throw new Error('[fillTextarea] CellInputDialog 已打開但找不到確認按鈕，無法回寫行欄位');
  }
  await confirmBtn.click();
  try {
    await cellDialog.waitFor({ state: 'hidden', timeout: CELL_DIALOG_CLOSE_MS });
  } catch {
    throw new Error('[fillTextarea] 點擊確認後 CellInputDialog 未關閉——回寫可能被校驗攔截，請檢查填入值');
  }
}
