/** Safe selection for Element UI el-select controls. */
import { Locator, Page } from '@playwright/test';
import { dumpDomSnapshot } from '../locator-diagnostics';
import { pollUntil, remainingTime } from '../../../shared/runtime';

export interface FillSelectOptions {
  locator: Locator;
  value: string;
  timeoutMs?: number;
}

interface ControlState { hidden: string[]; inputs: string[]; displays: string[] }
interface PopupBaseline { controlId?: string; visibleCount: number }

function normalize(value: string): string { return value.trim().replace(/\s+/g, ' '); }
function escapeAttributeValue(value: string): string { return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

async function controlState(locator: Locator): Promise<ControlState> {
  return locator.evaluate((el) => {
    const inputs = [el, ...Array.from(el.querySelectorAll('input,textarea,select'))]
      .filter((item) => /^(INPUT|TEXTAREA|SELECT)$/.test(item.tagName)) as HTMLInputElement[];
    const hidden: string[] = [];
    const visible: string[] = [];
    for (const input of inputs) {
      const value = (input.value ?? '').trim();
      if (input.type === 'hidden' || input.getAttribute('aria-hidden') === 'true') hidden.push(value);
      else if (value) visible.push(value);
    }
    const displays = Array.from(el.querySelectorAll('.el-select__tags-text, [data-selected-label]'))
      .map((item) => (item.textContent || '').trim().replace(/\s+/g, ' ')).filter(Boolean);
    return { hidden, inputs: visible, displays };
  }).catch(() => ({ hidden: [], inputs: [], displays: [] }));
}

function authoritativeValues(state: ControlState): string[] {
  // Presence of any hidden backing input makes that collection authoritative, including blanks.
  // An empty hidden value must never fall through to a matching display label.
  if (state.hidden.length) return state.hidden.map(normalize);
  const inputs = state.inputs.map(normalize).filter(Boolean);
  return inputs.length ? inputs : state.displays.map(normalize).filter(Boolean);
}

function expectedValueWritten(after: ControlState, before: ControlState, expectedValues: string[]): boolean {
  const expected = new Set(expectedValues.map(normalize).filter(Boolean));
  const current = authoritativeValues(after);
  if (!current.length || current.some((value) => !expected.has(value))) return false;
  return JSON.stringify(current) !== JSON.stringify(authoritativeValues(before));
}

async function popupBaseline(locator: Locator, page: Page): Promise<PopupBaseline> {
  const controls = await locator.evaluate((el) => {
    const candidates = [el, ...Array.from(el.querySelectorAll('[aria-controls], [aria-owns]'))];
    return candidates.flatMap((candidate) => [candidate.getAttribute('aria-controls'), candidate.getAttribute('aria-owns')])
      .filter((value): value is string => Boolean(value?.trim())).flatMap((value) => value.trim().split(/\s+/));
  }).catch(() => [] as string[]);
  const unique = [...new Set(controls)];
  if (unique.length > 1) throw new Error('[fillSelect] 觸發控件關聯了多個彈層 id，無法安全選擇');
  const visibleCount = await page.locator('.el-select-dropdown:visible').count().catch(() => 0);
  if (!unique.length && visibleCount > 0) throw new Error(`[fillSelect] 點擊前已有 ${visibleCount} 個未關聯可見下拉彈層，不能復用舊彈層`);
  return { controlId: unique[0], visibleCount };
}

async function resolveDropdown(page: Page, baseline: PopupBaseline, deadline: number): Promise<Locator> {
  const allVisible = page.locator('.el-select-dropdown:visible');
  const result = await pollUntil({
    condition: async () => {
      const count = await allVisible.count().catch(() => 0);
      if (baseline.controlId) {
        const associated = page.locator(`.el-select-dropdown[id="${escapeAttributeValue(baseline.controlId)}"]:visible`);
        const associatedCount = await associated.count().catch(() => 0);
        if (associatedCount > 1) throw new Error(`[fillSelect] 關聯彈層 id 命中 ${associatedCount} 個可見下拉框`);
        return associatedCount === 1 ? associated : undefined;
      }
      if (count > 1) throw new Error(`[fillSelect] 本次打開 ${count} 個可見下拉彈層，已拒絕按 DOM 順序猜選`);
      return count === 1 && baseline.visibleCount === 0 ? allVisible : undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 50, description: '等待本次觸發的下拉彈層',
  });
  if (!result) throw new Error('[fillSelect] 截止時間內沒有可證明屬於本控件的唯一可見下拉彈層');
  return result;
}

async function optionLabels(dropdown: Locator): Promise<string[]> {
  return dropdown.locator('.el-select-dropdown__item:visible').evaluateAll((items) =>
    items.map((item) => (item as HTMLElement).innerText.trim().replace(/\s+/g, ' ')).filter(Boolean),
  ).catch(() => []);
}

/** Open the select, require one trigger-associated/new popup and one full-label option, then verify the write. */
export async function fillSelect(options: FillSelectOptions): Promise<void> {
  const { locator, value, timeoutMs = 8000 } = options;
  if (!value.trim()) throw new Error('[fillSelect] value 不得為空');
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const page = locator.page();
  const before = await controlState(locator);
  const baseline = await popupBaseline(locator, page);
  await locator.scrollIntoViewIfNeeded({ timeout: remainingTime(deadline) });
  await locator.click({ timeout: remainingTime(deadline) });
  const dropdown = await resolveDropdown(page, baseline, deadline);
  const items = dropdown.locator('.el-select-dropdown__item:visible');
  let labels: string[] = [];
  const match = await pollUntil({
    condition: async () => {
      labels = await optionLabels(dropdown);
      const exact = labels.filter((label) => normalize(label) === normalize(value));
      if (exact.length > 1) throw new Error(`[fillSelect] 下拉中有 ${exact.length} 個完全相同的選項「${value}」`);
      if (exact.length === 1) return exact[0];
      const partial = labels.filter((label) => normalize(label).includes(normalize(value)));
      if (partial.length > 1) throw new Error(`[fillSelect] 下拉中有 ${partial.length} 個包含「${value}」的選項，已拒絕猜選：${partial.join('、')}`);
      return partial.length === 1 ? partial[0] : undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 100, description: '等待唯一匹配下拉選項',
  });
  if (!match) {
    await dumpDomSnapshot(locator, 'fillSelect');
    throw new Error(`[fillSelect] 找不到唯一匹配選項「${value}」；可見選項：${labels.slice(0, 20).join('、') || '無'}`);
  }

  const target = items.getByText(match, { exact: true });
  const targetCount = await target.count();
  if (targetCount !== 1 || !(await target.isVisible().catch(() => false))) {
    throw new Error(`[fillSelect] 選項完整文字「${match}」重新定位得到 ${targetCount} 個節點，已拒絕按 DOM 順序點選`);
  }
  await target.click({ timeout: remainingTime(deadline) });

  const verified = await pollUntil({
    condition: async () => {
      const after = await controlState(locator);
      return expectedValueWritten(after, before, [match, value]) ? after : undefined;
    },
    timeoutMs: remainingTime(deadline), deadline, intervalMs: 50, description: '確認下拉控件精確回寫預期值',
  });
  if (!verified) {
    await dumpDomSnapshot(locator, 'fillSelect');
    const after = await controlState(locator);
    throw new Error(`[fillSelect] 已點選「${match}」，但控件沒有變更為完整預期值（目前 authoritative=${JSON.stringify(authoritativeValues(after))}）`);
  }
}
