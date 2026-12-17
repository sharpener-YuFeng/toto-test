/** Safe date entry for Element UI el-date-picker controls. */
import { Locator, Page } from '@playwright/test';
import { pollUntil, remainingTime } from '../../../shared/runtime';

export interface FillDateOptions {
  locator: Locator;
  value: string;
  timeoutMs?: number;
}

interface Ymd { year: number; month: number; day: number }
interface PopupBaseline { controlId?: string; visibleCount: number }

function parseYMD(value: string): Ymd | null {
  const match = value.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (!match) return null;
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const check = new Date(date.year, date.month - 1, date.day);
  return check.getFullYear() === date.year && check.getMonth() === date.month - 1 && check.getDate() === date.day ? date : null;
}

function valueCommitted(raw: string, ymd: Ymd): boolean {
  const match = (raw ?? '').trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  return !!match && Number(match[1]) === ymd.year && Number(match[2]) === ymd.month && Number(match[3]) === ymd.day;
}

function escapeAttributeValue(value: string): string { return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

async function popupBaseline(locator: Locator, page: Page): Promise<PopupBaseline> {
  const ids = await locator.evaluate((el) => {
    const candidates = [el, ...Array.from(el.querySelectorAll('[aria-controls], [aria-owns]'))];
    return candidates.flatMap((candidate) => [candidate.getAttribute('aria-controls'), candidate.getAttribute('aria-owns')])
      .filter((value): value is string => Boolean(value?.trim())).flatMap((value) => value.trim().split(/\s+/));
  }).catch(() => [] as string[]);
  const unique = [...new Set(ids)];
  if (unique.length > 1) throw new Error('[fillDate] 日期控件關聯了多個彈層 id，無法確定日期面板');
  const visibleCount = await page.locator('.el-picker-panel:visible').count().catch(() => 0);
  if (!unique.length && visibleCount > 0) throw new Error(`[fillDate] 點擊前已有 ${visibleCount} 個未關聯可見日期面板，不能復用舊彈層`);
  return { controlId: unique[0], visibleCount };
}

async function visiblePickerPanel(page: Page, baseline: PopupBaseline, deadline: number): Promise<Locator | null> {
  const allVisible = page.locator('.el-picker-panel:visible');
  const result = await pollUntil({
    condition: async () => {
      const count = await allVisible.count().catch(() => 0);
      if (baseline.controlId) {
        const associated = page.locator(`.el-picker-panel[id="${escapeAttributeValue(baseline.controlId)}"]:visible`);
        const associatedCount = await associated.count().catch(() => 0);
        if (associatedCount > 1) throw new Error(`[fillDate] 關聯彈層 id 命中 ${associatedCount} 個可見日期面板`);
        return associatedCount === 1 ? associated : undefined;
      }
      if (count > 1) throw new Error(`[fillDate] 本次打開 ${count} 個可見日期彈層，已拒絕猜選`);
      return count === 1 && baseline.visibleCount === 0 ? allVisible : undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 50, description: '等待本次觸發的日期面板',
  });
  return result ?? null;
}

async function inputValue(target: Locator): Promise<string> {
  return target.inputValue().catch(() => '');
}

async function pressEnterAndVerify(page: Page, target: Locator, value: string, expected: Ymd | null, deadline: number): Promise<void> {
  remainingTime(deadline);
  await page.keyboard.press('Enter');
  const committed = await pollUntil({
    condition: async () => {
      const current = await inputValue(target);
      return expected ? valueCommitted(current, expected) : current.trim() === value.trim();
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 50, description: '確認日期輸入已提交',
  });
  if (!committed) throw new Error(`[fillDate] 日期未精確寫入預期值 ${value}（目前值=${JSON.stringify(await inputValue(target))}）`);
}

/** Fill a date and verify that the control committed the requested calendar day. */
export async function fillDate(options: FillDateOptions): Promise<void> {
  const { locator, value, timeoutMs = 8000 } = options;
  if (!value.trim()) throw new Error('[fillDate] value 不得為空');
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const expected = parseYMD(value);
  const page = locator.page();
  const controlIdSource = locator;
  const before = await inputValue(locator);
  const baseline = await popupBaseline(controlIdSource, page);
  await locator.scrollIntoViewIfNeeded({ timeout: remainingTime(deadline) });
  await locator.click({ timeout: remainingTime(deadline) });

  // tagName is realm-independent; instanceof HTMLInputElement fails for iframe-owned controls.
  const selfInput = await locator.evaluate((element) => element.tagName === 'INPUT').catch(() => false);
  const childInput = locator.locator('input');
  const childCount = selfInput ? 0 : await childInput.count();
  if (childCount > 1) throw new Error(`[fillDate] 日期控件內有 ${childCount} 個 input，無法確定輸入目標`);
  const target = selfInput ? locator : childCount === 1 ? childInput : locator;
  await target.fill('', { timeout: remainingTime(deadline) });
  await target.fill(value, { timeout: remainingTime(deadline) });

  // Give a newly opened calendar a short part of the same budget; text-entry controls use Enter.
  const panelDeadline = Math.min(deadline, Date.now() + 350);
  const panel = await visiblePickerPanel(page, baseline, panelDeadline);
  if (!panel || !expected) {
    await pressEnterAndVerify(page, target, value, expected, deadline);
    return;
  }

  remainingTime(deadline);
  await page.keyboard.press('Enter');
  const enterCommitted = await pollUntil({
    condition: async () => {
      const closed = !(await panel.isVisible().catch(() => true));
      return closed && valueCommitted(await inputValue(target), expected);
    },
    timeoutMs: Math.min(remainingTime(deadline), 800), deadline, intervalMs: 40, description: '等待 Enter 提交並關閉日期面板',
  });
  if (enterCommitted) return;

  let fallbackPanel = await visiblePickerPanel(page, baseline, deadline);
  if (!fallbackPanel) {
    await locator.click({ timeout: remainingTime(deadline) });
    fallbackPanel = await visiblePickerPanel(page, baseline, deadline);
  }
  if (!fallbackPanel) throw new Error(`[fillDate] 日期未提交，且無法打開唯一關聯新面板（value=${value}）`);

  const yearLabel = fallbackPanel.locator('.el-date-picker__header-label').filter({ hasText: /^\s*\d{4}\s*年?\s*$/ });
  const monthLabels = fallbackPanel.locator('.el-date-picker__header-label');
  const monthLabel = monthLabels.filter({ hasText: /\d{1,2}\s*月/ });
  const yearCount = await yearLabel.count();
  const monthCount = await monthLabel.count();
  if (yearCount !== 1 || monthCount !== 1) throw new Error('[fillDate] 日期面板年月標題結構不唯一');

  const atTargetMonth = await pollUntil({
    condition: async () => {
      const year = Number((await yearLabel.textContent().catch(() => '')).replace(/\D/g, ''));
      const monthText = await monthLabel.textContent().catch(() => '');
      const month = Number(monthText.match(/\d{1,2}/)?.[0] ?? 0);
      if (year === expected.year && month === expected.month) return true;
      const later = !year || !month || expected.year * 12 + expected.month > year * 12 + month;
      const button = fallbackPanel!.locator(later
        ? '.el-date-picker__next-btn[aria-label="下個月"]'
        : '.el-date-picker__prev-btn[aria-label="上個月"]');
      const count = await button.count();
      if (count !== 1) throw new Error(`[fillDate] 月份導航按鈕應唯一，實際 ${count} 個`);
      await button.click({ timeout: remainingTime(deadline) });
      return undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 100, description: `導航至 ${expected.year}-${expected.month}`,
  });
  if (!atTargetMonth) throw new Error(`[fillDate] 截止時間內日期面板未能導航至 ${expected.year}-${expected.month}`);

  const dayCell = fallbackPanel.locator('td.available').filter({ hasText: new RegExp(`^\\s*${expected.day}\\s*$`) });
  const dayCount = await dayCell.count();
  if (dayCount !== 1 || !(await dayCell.isVisible().catch(() => false))) {
    throw new Error(`[fillDate] 當前日期面板中可選日 ${expected.day} 匹配到 ${dayCount} 個，已拒絕猜選`);
  }
  await dayCell.click({ timeout: remainingTime(deadline) });
  const cellCommitted = await pollUntil({
    condition: async () => valueCommitted(await inputValue(target), expected),
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 50, description: '確認日期單元格精確提交',
  });
  if (!cellCommitted) {
    throw new Error(`[fillDate] 日期單元格點選後未精確寫入預期值 ${value}（原值=${JSON.stringify(before)}，目前值=${JSON.stringify(await inputValue(target))}）`);
  }
}
