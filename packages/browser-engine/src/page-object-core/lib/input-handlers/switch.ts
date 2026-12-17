/**
 * 開關/勾選 (switch / boolean-checkbox / checkbox / checkbox-button)
 */
import { Locator } from '@playwright/test';
import { dumpDomSnapshot } from '../locator-diagnostics';
import { waitForLocatorState } from '../wait-helpers';

export interface FillSwitchOptions {
  locator: Locator;
  value: string;
}

/**
 * 填寫開關或勾選框。
 *
 * 點擊切換狀態。若提供 value，僅在目標狀態與當前不同時點擊：
 * - truthy 值（'true'/'是'/'yes'/'1'）→ 確保 checked
 * - falsy 值（'false'/'否'/'no'/'0'）→ 確保 unchecked
 *
 * @param locator  已定位的 switch/checkbox 組件 Locator
 * @param value    目標狀態（可選，不填則直接點擊切換）
 */
export async function fillSwitch(options: FillSwitchOptions): Promise<void> {
  const { locator, value } = options;
  await locator.scrollIntoViewIfNeeded();
  const truthy = ['true', '是', 'yes', '1', 'on'];
  const targetChecked = truthy.includes(value.toLowerCase());

  // 嘗試找 el-switch 或 checkbox input 判斷當前狀態。
  // ⚠️ 組件自身即 input[type=checkbox] 時直接判別自身；否則內層 .el-switch / checkbox
  //    可能延遲掛載（顯示/隱藏切換），先 waitFor 確認再作判別，不能立即 count() 就誤判。
  const isSelfCheckbox = await locator
    .evaluate((el) => el instanceof HTMLInputElement)
    .catch(() => false);
  const switchEl = isSelfCheckbox
    ? locator
    : (await waitForLocatorState({ locator: locator.locator('.el-switch, input[type="checkbox"]').first(), state: 'attached' })
      ? locator.locator('.el-switch, input[type="checkbox"]').first()
      : undefined);

  if (switchEl) {
    const isChecked = await switchEl.evaluate((el) => {
      if (el instanceof HTMLInputElement) return el.checked;
      return el.classList.contains('is-checked');
    });
    if (isChecked !== targetChecked) {
      await locator.click();
    }
  } else {
    // 兜底：找不到 switch/checkbox 元素 → dump 診斷快照並嘗試直接點擊
    await dumpDomSnapshot(locator, 'fillSwitch');
    await locator.click();
  }
}
