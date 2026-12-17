/**
 * vxe-table 展開列（type="expand"）行級展開原語。
 *
 * DOM 契約（vxe-table 2.9.12 源碼實證 lib/cell/src/cell.js renderExpandCell /
 * lib/body/src/body.js L432-448（三個 class 分處 L433/L438/L446）；真頁探針複核見 skills/docs/nested-scope-填寫支持改造計劃.md §10）：
 *   資料行 cell 內觸發器：<span class="vxe-table--expanded is--active?"><i class="vxe-table--expand-btn ..."></i></span>
 *   展開內容行：資料行緊隨兄弟 <tr class="vxe-body--expanded-row">
 *     → <td class="vxe-body--expanded-column"><div class="vxe-body--expanded-cell">…#content slot…</div></td></tr>
 * 約定登記：skills/docs/page-object-locator-rules.md（Task 7 §1.7）。
 */
import { Locator } from '@playwright/test';
import { validateLocator } from '../locator-diagnostics';
import { waitForLocatorState } from '../wait-helpers';

/** 展開觸發器（span 本體，點擊即切換；is--active = 已展開） */
export const EXPAND_TRIGGER_SELECTOR = '.vxe-table--expanded';
/** 展開內容行 class（資料行緊隨兄弟 tr） */
export const EXPANDED_ROW_CLASS = 'vxe-body--expanded-row';
/** 展開內容掛載等待（ms）：展開為前端即時渲染，10s 覆蓋慢環境 */
export const EXPAND_CONTENT_MOUNT_MS = 10_000;
/** 觸發器可見等待（ms） */
const TRIGGER_VISIBLE_MS = 5_000;

/** 展開內容行定位：資料行的緊隨兄弟 tr.vxe-body--expanded-row（同步鏈建構，不含等待）。 */
export function getExpandContent(row: Locator): Locator {
  return row.locator(`xpath=following-sibling::tr[1][contains(@class,"${EXPANDED_ROW_CLASS}")]`);
}

/**
 * 確保目標行處於展開態（冪等）：內容行已掛載 → 直接返回；未掛載 → 點擊觸發器並等待內容行。
 * accordion 互斥場景天然兼容：每次調用重新確保自身行展開（fill 緊隨解析，窗口極小）。
 *
 * @returns 展開內容行 Locator（供上層作為內層面板的定位 scope）
 */
export async function ensureRowExpanded(options: {
  row: Locator;
  timeoutMs?: number;
}): Promise<Locator> {
  const { row, timeoutMs = EXPAND_CONTENT_MOUNT_MS } = options;
  const content = getExpandContent(row);
  if ((await content.count()) > 0) return content;

  const trigger = row.locator(EXPAND_TRIGGER_SELECTOR).first();
  const visible = await waitForLocatorState({ locator: trigger, state: 'visible', timeoutMs: TRIGGER_VISIBLE_MS });
  if (!visible) {
    await validateLocator({ locator: trigger, level: 'L4:ExpandTrigger', selector: EXPAND_TRIGGER_SELECTOR, parentLocator: row });
    throw new Error(`[ensureRowExpanded] 展開觸發器 ${EXPAND_TRIGGER_SELECTOR} 不可見（該行可能無展開列，或行 Locator 命中 fixed 列克隆——resolveScope 已收斂 main-wrapper，請回報重現路徑）`);
  }
  await trigger.click();
  const mounted = await waitForLocatorState({ locator: content, state: 'attached', timeoutMs });
  if (!mounted) {
    await validateLocator({ locator: content, level: 'L4:ExpandContent', selector: `tr.${EXPANDED_ROW_CLASS}`, parentLocator: row });
    throw new Error(`[ensureRowExpanded] 展開內容行 tr.${EXPANDED_ROW_CLASS} 未掛載（點擊後等待 ${timeoutMs}ms）`);
  }
  return content;
}
