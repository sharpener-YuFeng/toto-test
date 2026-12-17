/**
 * 文字輸入 (text / decimal / input)
 */
import { Locator } from '@playwright/test';
import { assertNoBlockingOverlay, waitForLocatorState } from '../wait-helpers';

export interface FillTextOptions {
  locator: Locator;
  value: string;
}

/**
 * 填寫文字欄位（input / decimal / text）。
 *
 * @param locator  已定位的輸入組件 Locator
 * @param value    填入值
 */
export async function fillText(options: FillTextOptions): Promise<void> {
  const { locator, value } = options;
  await locator.scrollIntoViewIfNeeded();
  // 疊層前置檢查：被殘留全屏彈窗（.el-dialog__wrapper.page-edit）覆蓋時快速失敗，避免 click 重試到 actionTimeout
  await assertNoBlockingOverlay({ locator, action: '填寫文字框' });
  await locator.click();
  // vxe-table 的 text/decimal 欄位可能以 div 包裝 input（L6 定位到包裝層）。
  // 與 fillDate/fillTextarea 一致：組件本身非 input 時，找內層 input/textarea 填值。
  // ⚠️ 以 tagName / isContentEditable 判別（不用 `instanceof HTMLInputElement`：wujie 內容環境下
  //    instanceof 會誤判 false，白白吃滿下方內層等待超時——textarea.ts 同構修正 2026-09）。
  // ⚠️ 內層 input 可能延遲掛載（顯示/隱藏切換）：本體不可填時才先 waitFor 確認再決定填值目標。
  const selfInfo = await locator
    .evaluate((el) => {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      return { fillable: tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable === true };
    })
    .catch(() => null);
  const target = selfInfo?.fillable
    ? locator
    : (await waitForLocatorState({ locator: locator.locator('input, textarea').first(), state: 'attached' })
      ? locator.locator('input, textarea').first()
      : locator);
  await target.fill('');
  await target.fill(value);
}
