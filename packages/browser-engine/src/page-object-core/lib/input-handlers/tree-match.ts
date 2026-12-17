/**
 * 樹節點匹配的純函數，供離線測試與 DOM 掃描共用同一套 exact/prefix/leaf 規則。
 * DOM 掃描在 `tree.ts` 中另行批量完成，限定於已證明關聯的可見彈層；之後用穩定鍵或完整標籤
 * 重新定位，最後透過 Playwright Locator.click() 點選並核對控件實際回寫值。
 *
 * 匹配從嚴格到寬鬆：
 *   1. `exact`：完整標籤等於目標；
 *   2. `prefix`：完整標籤以目標開頭，或移除 `數字 - ` 編號後以目標開頭；
 *   3. 其他：不選。
 *
 * 樹掃描需保留「裸前綴」和「剝編號前綴」兩種情況。例如目標可能帶編號，
 * 也可能只有「示例組」而候選標籤是「202 - 示例組 A」。
 *
 * 父節點不可選。DOM 有 `.is-leaf` 可證明葉節點；有非葉箭頭或 `aria-expanded` 可證明它是父節點。
 * 父/葉狀態未知時不擴大選擇範圍，除非具體 adapter 已證明穩定業務鍵在彈層內唯一。
 *
 * 排序只供診斷，不裁決多個業務候選。最高匹配檔位有兩個以上可選葉節點即報歧義，
 * 不依賴深度、標籤長度或 DOM 順序。`nodeKey` 用於掃描階段去掉同一 DOM 節點的重複命中。
 */

/** 節點標籤的編號前綴：`202 - ` / `123 - ` / `456 -`。 */
const NODE_CODE_RE = /^\s*\d+\s*-\s*/;

/** 剝掉節點標籤的編號前綴；無編號時原樣返回。 */
export function stripNodeCode(label: string): string {
  return label.replace(NODE_CODE_RE, '').trim();
}

export type MatchTier = 'exact' | 'prefix' | 'none';

export interface NodeCandidateLike {
  index: number;
  text: string;
  depth: number;
  /**
   * 是否葉節點。
   * · `true`  ＝ 展開箭頭 class 含 `is-leaf`（DOM 實證可選節點）
   * · `false` ＝ 展開箭頭 class 為 `expanded`/`collapsed`（**父節點，不可選**）
 * · 省略/`undefined` ＝ 無法判定，**不可選**；只有帶有穩定唯一業務鍵時呼叫端才可另行適配
   */
  isLeaf?: boolean;
  /** 非 Element 樹在父/葉未知時可用；生產掃描器必須先證明該鍵在本彈層內唯一。 */
  stableOptionKey?: string;
  /**
   * 節點身分鍵（可選）：同一個 DOM 節點被 `NODE_SELECTOR` 以多個選擇器層級重複命中時，
   * 各次命中的 `nodeKey` 相同（樹內以 `.el-tree-node__content` 的索引為準）。
   * `dedupeSameNode()` 依此去重；**未提供時視為彼此不同的節點**（純函數測試可直接省略）。
   */
  nodeKey?: string;
}

/** `rankTreeNodes()` 的輸出：原始候選 ＋ 匹配檔位。 */
export type RankedNode = NodeCandidateLike & { tier: MatchTier };

/** 判定單個節點的匹配級別。 */
export function classifyNode(label: string, target: string): MatchTier {
  const t = target.trim();
  if (!t) return 'none';
  if (label === t) return 'exact';                                    // 完全相等
  if (label.startsWith(t)) return 'prefix';                            // 裸前綴（目標自帶編號）
  if (stripNodeCode(label).startsWith(t)) return 'prefix';             // 剝編號後前綴（目標僅名稱）
  return 'none';
}

/**
 * 排序候選節點，取最佳。
 *
 * 排序鍵（依次比較）：
 *   1. `exact` 優先於 `prefix` 優先於 `none`
 *   2. ⭐ **葉節點優先於父節點**（`isLeaf === false` 降權）——父節點點擊＝展開而非選值
 *   3. 同級取**最深（葉）節點**（層級樹中父節點點擊＝展開而非選值，靜默失敗）
 *   4. 同深度取**最短標籤**（最貼近目標）
 *
 * ⚠️ 排序只提供診斷順序；不能靠最短標籤或 DOM 順序在多個業務目標葉節點間作選擇。
 * ⚠️ 本函式**不去重**：同一 DOM 節點的重複命中請先經 `dedupeSameNode()`。
 */
export function rankTreeNodes(cands: NodeCandidateLike[], target: string): RankedNode[] {
  const scored = cands.map((c) => ({ ...c, tier: classifyNode(c.text, target) }));
  const tierRank = (t: MatchTier) => (t === 'exact' ? 0 : t === 'prefix' ? 1 : 2);
  const leafRank = (c: NodeCandidateLike) => (c.isLeaf === true ? 0 : c.isLeaf === undefined ? 1 : 2);
  return scored.sort((a, b) => {
    if (tierRank(a.tier) !== tierRank(b.tier)) return tierRank(a.tier) - tierRank(b.tier);
    if (leafRank(a) !== leafRank(b)) return leafRank(a) - leafRank(b); // ⭐ 葉節點壓過父節點
    if (b.depth !== a.depth) return b.depth - a.depth;
    return a.text.length - b.text.length;
  });
}

/**
 * 去除「同一個 DOM 節點被重複收集」的候選（`nodeKey` 相同者只留首個），順序不變。
 *
 * ⚠️ **歧義偵測的前置步驟，且必須在排序之前**：填值用的 `NODE_SELECTOR` 同時命中
 *   `.el-tree-node__content` 與其內層 `.toto-tree-node`，同一個節點會被收進候選**兩次**
 *   （兩份的 `text`／`depth`／`isLeaf` 完全相同）⇒ 不去重則 top1/top2 是「同一節點的兩份副本」，
 *   真並列的節點被擠到第 3/4 名，**整條歧義規則靜默失效、又回到按 DOM 順序隨機選中**（變異測試實證）。
 *
 * ⚠️ 必須在**排序之前**呼叫（`tree.ts` 內聯亦同）：否則真並列的節點被擠到第 3/4 名，
 *   top1/top2 變成同一節點的兩份副本，規則靜默失效（已以變異測試實證）。
 *
 * `nodeKey` 未提供者一律視為彼此不同的節點（不影響純函數測試）。
 */
export function dedupeSameNode<T extends NodeCandidateLike>(cands: T[]): T[] {
  const seen = new Set<string>();
  return cands.filter((c) => {
    if (c.nodeKey === undefined) return true;
    if (seen.has(c.nodeKey)) return false;
    seen.add(c.nodeKey);
    return true;
  });
}

/** 並列（歧義）的葉節點群。 */
export interface LeafTie {
  /** 並列葉節點的**節點數**（同標籤的不同節點分開計數）。 */
  count: number;
  /** 去重後的標籤（供人閱讀；順序＝排序結果順序）。 */
  texts: string[];
}

/**
 * ⭐ 判定「最高匹配檔位是否有多個業務目標葉節點」。排序鍵只提供診斷順序。
 *
 * 觸發條件（刻意收窄，見檔頭「歧義暴露」節）：
 *   · 只檢查最高的 exact/prefix 檔位，低檔位候選不擴大匹配範圍
 *   · 最高檔位有兩個以上非父節點，即拒絕猜測（不由深度、標籤長度或 DOM 順序裁決）
 *   · 同一個 DOM 節點先由 `dedupeSameNode()` 去重；此函數亦防止 nodeKey 相同者重複計數
 *
 * @returns 有歧義回傳並列群（`count ≥ 2`），無歧義回 `null`。
 *   父節點不計為可選葉節點；不同檔位只考慮較高檔位。
 */
export function findLeafTie(ranked: RankedNode[]): LeafTie | null {
  const tier = ranked.find((candidate) => candidate.tier !== 'none')?.tier;
  if (!tier) return null;
  const seen = new Set<string>();
  const leaves = ranked.filter((candidate) => {
    if (candidate.tier !== tier || (candidate.isLeaf !== true && !(candidate.isLeaf === undefined && candidate.stableOptionKey?.trim()))) return false;
    if (candidate.nodeKey !== undefined) {
      if (seen.has(candidate.nodeKey)) return false;
      seen.add(candidate.nodeKey);
    }
    return true;
  });
  if (leaves.length < 2) return null;
  return { count: leaves.length, texts: Array.from(new Set(leaves.map((candidate) => candidate.text))) };
}

/** 最佳候選是否達到「可直接點擊」的高置信門檻（**只管檔位，不管父/葉**）。 */
export function isHighConfidence(tier: MatchTier): boolean {
  return tier === 'exact' || tier === 'prefix';
}

/**
 * 候選是否**已證實為父節點**（展開節點）——點擊只展開/高亮，不回寫值，故不可選。
 *
 * 只認 `isLeaf === false`（有 DOM 證據）；`undefined`（無法判定）不算父節點，
 * 但也不代表可選。是否可選由 `isSelectable()` 額外要求葉節點證據或穩定唯一鍵。
 */
export function isParentNode(cand: Pick<NodeCandidateLike, 'isLeaf'>): boolean {
  return cand.isLeaf === false;
}

/**
 * ⭐ 最佳候選是否**可以點擊**＝高置信檔位 **且** 非父節點 **且** 非並列歧義。
 *
 * `clickExact` 模式以此為閘門：最佳候選是父節點時**不點擊**（`clicked=false`），
 * 讓既有的「重填搜尋＋輪詢」流程走完，最後由既有的拋錯路徑報出**父節點命中**的可讀診斷。
 *
 * @param ambiguous `findLeafTie()` 的結果（`null` ＝ 無並列）。預設 `false`＝只看檔位與父/葉，
 *        保持舊呼叫端行為；生產路徑（`tree.ts`）**必須**把 `findLeafTie()` 的結果傳進來，
 *        `clickAny` 兜底亦同——兜底也不該猜。
 */
export function isSelectable(cand: Pick<NodeCandidateLike, 'isLeaf' | 'stableOptionKey'> & { tier: MatchTier }, ambiguous = false): boolean {
  const hasLeafEvidence = cand.isLeaf === true;
  const hasStableOptionKey = cand.isLeaf === undefined && Boolean(cand.stableOptionKey?.trim());
  return isHighConfidence(cand.tier) && !isParentNode(cand) && (hasLeafEvidence || hasStableOptionKey) && !ambiguous;
}
