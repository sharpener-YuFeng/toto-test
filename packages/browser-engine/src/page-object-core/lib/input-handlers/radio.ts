/**
 * Radio 按鈕 (radio / wf-task-event / wf-task-handled)
 */
import { Locator } from '@playwright/test';
import { dumpDomSnapshot } from '../locator-diagnostics';

export interface FillRadioOptions {
  locator: Locator;
  value: string;
}

/** 等待目標選項出現的最長時限（ms）。wf-task-event（處理結果）等選項由後端異步載入，
 *  載入完成前頁面可能只有默認/禁用佔位選項，立即 count 會誤判「找不到」。 */
const OPTION_WAIT_TIMEOUT = 10_000;

/**
 * 填寫 Radio 組（Element UI el-radio-group / wf-task-event）。
 *
 * 多重定位策略（範圍優先，避免誤點其他 radio group）：
 *   0. 先「等目標文字選項在當前 group 內出現」再點擊——處理結果類（wf-task-event）
 *      選項為異步載入，需等待真實選項渲染（避免誤判「找不到」或點到禁用佔位項）；
 *   1. group 內直接匹配；2. 父級 .el-radio-group；3. 全域 label 兜底。
 *
 * @param locator  已定位的 radio group 組件 Locator
 * @param value    要選擇的 radio 文字（如「提交審批」「通過」）
 */
export async function fillRadio(options: FillRadioOptions): Promise<void> {
  const { locator, value } = options;
  await locator.scrollIntoViewIfNeeded();

  // ── 0. 異步載入保護：在「當前 group 範圍內」等目標選項出現再點擊 ──
  // 範圍限定在 locator（radio group）內，避免誤點其他 group（如行內處理結果欄）的同名選項；
  // 找不到 → 靜默落入下方既有策略（最終仍無 → 原 dump 診斷 throw）。
  const scopedTarget = locator.locator(
    `.el-radio:has-text("${value}"), .el-radio-button:has-text("${value}"), label:has-text("${value}")`,
  ).first();
  try {
    await scopedTarget.waitFor({ state: 'visible', timeout: OPTION_WAIT_TIMEOUT });
    // click 自帶 actionability（等 enabled/stabile），避免點到禁用佔位項
    await scopedTarget.click({ timeout: OPTION_WAIT_TIMEOUT });
    return;
  } catch {
    // 超時：可能是 group 內結構特殊（選項在 popper/其他容器），落入既有策略
  }

  // 策略1：在 radio group 內找 matching text
  const radioLabel = locator.locator(
    `.el-radio:has-text("${value}"), label:has-text("${value}")`,
  ).first();
  if (await radioLabel.count() > 0) {
    await radioLabel.click();
    return;
  }

  // 策略2：在父級 .el-radio-group 中查找
  const groupRadio = locator.locator(
    `.el-radio-group .el-radio:has-text("${value}"), .el-radio-group label:has-text("${value}")`,
  ).first();
  if (await groupRadio.count() > 0) {
    await groupRadio.click();
    return;
  }

  // 策略3：直接用文字匹配
  const globalRadio = locator.page().locator(`label:has-text("${value}")`).first();
  if (await globalRadio.count() > 0) {
    await globalRadio.click();
  } else {
    // 收集所有可見 radio/label 文字供診斷
    const allLabels = locator.locator('.el-radio, label');
    const count = await allLabels.count();
    const samples: string[] = [];
    for (let i = 0; i < Math.min(count, 10); i++) {
      const t = (await allLabels.nth(i).textContent().catch(() => ''))?.trim();
      if (t) samples.push(t);
    }
    const hint = samples.length ? `，可見選項：[${samples.join('、')}]` : '';
    await dumpDomSnapshot(locator, 'fillRadio');
    throw new Error(
      `[fillRadio] 找不到匹配的 Radio 選項「${value}」${hint}`,
    );
  }
}
