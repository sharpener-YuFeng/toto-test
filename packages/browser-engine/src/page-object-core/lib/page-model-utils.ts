/**
 * pageModelUtils — pageModel 樹查詢工具（參考 toto-ff 的 $M / PageModelUtils.js）
 *
 * 職責：在 models/page/*.json 的 pageModel 控件樹上做純查詢——
 *   - findNode(root, selector)：依 ref/id/componentType/_featureId 等屬性等值、前綴（^=）、後綴（$=）匹配
 *   - getNodeByRef / getNodeById：便捷封裝（findNode 的 [ref=…] / [id=…] 形態）
 *   - findButtonByFeature：按 _featureId 反查按鈕節點（含中文名 _label/name）
 *
 * 設計約束：
 *   - 只查詢不修改：所有函數均為純函數，不原地改 node
 *   - 參考 $M 的 selector 語法但僅取所需子集（等值/前綴/後綴/逗號多條件；global 返回數組）
 *   - 通用核心庫：不依賴任何業務字段；按鈕權限特性字段統一為 _featureId（頁面模型生成器注入）
 *
 * 規範依據：page-object-core/DESIGN.md、skills/docs/skill-vs-salary-separation.md
 */
import type { PageModelNode } from './types';

// ============================================================================
// Selector 解析（$M 風格：[property=value] / [property^=value] / [property$=value]）
// ============================================================================

interface PropertyFilter {
  property: string;
  /** undefined = 只要求存在該屬性 */
  value?: string;
  /** 匹配模式：eq | prefix | suffix */
  mode: 'eq' | 'prefix' | 'suffix';
}

/** 解析單條 selector 為屬性過濾清單（與 $M 的 getPropertyFilters 語法一致）。 */
function parseSelector(selector: string): PropertyFilter[] {
  const filters: PropertyFilter[] = [];
  const regex = /\[([\s\S]+?)]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(selector)) !== null) {
    const body = match[1].trim();
    let mode: PropertyFilter['mode'] = 'eq';
    let separator = '=';
    if (body.includes('^=')) {
      mode = 'prefix';
      separator = '^=';
    } else if (body.includes('$=')) {
      mode = 'suffix';
      separator = '$=';
    }
    const idx = body.indexOf(separator);
    if (idx < 0) {
      filters.push({ property: body, mode: 'eq' });
      continue;
    }
    const property = body.slice(0, idx).trim();
    const value = body.slice(idx + separator.length).trim();
    filters.push({ property, value, mode });
  }
  return filters;
}

/** 單節點匹配一組屬性過濾（全部命中才 true）。 */
function matchFilters(node: Record<string, unknown>, filters: PropertyFilter[]): boolean {
  for (const f of filters) {
    const v = node[f.property];
    if (f.value === undefined) {
      if (v === undefined || v === null) return false;
      continue;
    }
    if (typeof v !== 'string' && typeof v !== 'number') return false;
    const s = String(v);
    if (f.mode === 'prefix' && !s.startsWith(f.value)) return false;
    if (f.mode === 'suffix' && !s.endsWith(f.value)) return false;
    if (f.mode === 'eq' && s !== f.value) return false;
  }
  return true;
}

// ============================================================================
// 樹遍歷
// ============================================================================

/** 深度優先遍歷（前序），返回所有節點。 */
function walkNodes(node: unknown, out: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) walkNodes(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  out.push(rec);
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) walkNodes(child, out);
  }
  return out;
}

// ============================================================================
// 公開 API
// ============================================================================

export interface FindNodeOptions {
  /** 是否返回全部匹配節點（true 返回陣列；false 返回第一個或 null） */
  global?: boolean;
}

/**
 * 在 pageModel 樹上依 selector 查詢節點（$M 語法子集）。
 *
 * selector 範例：
 *   - '[ref=btnSave]'           等值匹配 ref
 *   - '[id=panel_xxx]'          等值匹配 id
 *   - '[componentType^=button-]' 前綴匹配 componentType
 *   - '[ref$=Workflow]'         後綴匹配 ref
 *   - '[componentType=table] [ref=tbl]' 逗號分隔 = 任一匹配（注意以逗號分隔，非空格）
 *   - '_featureId'              只要求存在該屬性（無值）
 *
 * @param root pageModel 樹根（pageModel 或任一子節點）
 * @param selector 屬性選擇器（逗號分隔多條件，任一命中即算）
 * @param opts.global true 時返回全部匹配節點陣列；false（預設）返回第一個或 null
 * @returns 匹配節點（global=false 時單個或 null；global=true 時陣列）
 */
export function findNode(
  root: unknown,
  selector: string,
  opts: FindNodeOptions = {},
): Record<string, unknown> | Record<string, unknown>[] | null {
  if (!root || !selector) return opts.global ? [] : null;
  const all = walkNodes(root, []);
  const selectors = selector.split(',').map((s) => s.trim()).filter(Boolean);
  const hits = all.filter((node) =>
    selectors.some((sel) => {
      const filters = parseSelector(sel);
      if (filters.length === 0) return false;
      return matchFilters(node, filters);
    }),
  );
  if (opts.global) return hits;
  return hits.length > 0 ? hits[0] : null;
}

/** 依 ref 精確查詢節點（找不到回 null）。 */
export function getNodeByRef(root: unknown, ref: string): Record<string, unknown> | null {
  const hit = findNode(root, `[ref=${ref}]`);
  return (hit as Record<string, unknown>) || null;
}

/** 依 id 精確查詢節點（找不到回 null）。 */
export function getNodeById(root: unknown, id: string): Record<string, unknown> | null {
  const hit = findNode(root, `[id=${id}]`);
  return (hit as Record<string, unknown>) || null;
}

/**
 * 依 id 或 ref 查節點，並回傳 root → 目標節點的**路徑**（含自身；找不到回 null）。
 *
 * 與 findNode / getNodeById 的差別：額外帶回祖先鏈，供需要「往上找所屬面板 /
 * 判斷是否落在某表格內」的場景使用（如 captureSnapshot 的元素級 dump 判層）。
 *
 * @param root     pageModel 樹根（loadPageModel 的回傳值）
 * @param idOrRef  節點 id 或 ref（兩者取先命中者；同一節點通常 id=ref，表格除外）
 * @returns        根到目標節點的路徑陣列（至少 1 個元素）；未命中回 null
 */
export function findNodePath(root: unknown, idOrRef: string): Array<Record<string, unknown>> | null {
  if (!root || !idOrRef) return null;
  const target = String(idOrRef);
  const dfs = (node: unknown, chain: Array<Record<string, unknown>>): Array<Record<string, unknown>> | null => {
    if (node == null || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = dfs(item, chain);
        if (hit) return hit;
      }
      return null;
    }
    const rec = node as Record<string, unknown>;
    const next = [...chain, rec];
    const id = rec.id != null ? String(rec.id) : '';
    const ref = rec.ref != null ? String(rec.ref) : '';
    if ((id && id === target) || (ref && ref === target)) return next;
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) {
        const hit = dfs(child, next);
        if (hit) return hit;
      }
    }
    return null;
  };
  return dfs(root, []);
}

/**
 * 依 _featureId 反查按鈕節點（供 assertFeaturePermission 取中文名等元數據）。
 *
 * 匹配範圍：整個 pageModel 樹中 `_featureId === featureId` 的節點
 * （生成器由 Vue v-if="grantedPermissions.features['xxx']" 注入）。
 * 返回第一個命中（同一 feature 通常只對應一個按鈕；多個時用 findNode 全查）。
 *
 * @param pageModelRoot 控件樹根節點（PO 內嵌 PAGE_MODEL 的 pageModel 樹）
 * @param featureId 特性權限 id
 * @returns 按鈕節點（含 _label / name / ref / id / componentType）或 null
 */
export function findButtonByFeature(
  pageModelRoot: PageModelNode,
  featureId: string,
): Record<string, unknown> | null {
  if (!pageModelRoot || !featureId) return null;
  const hit = findNode(pageModelRoot as unknown, `[_featureId=${featureId}]`);
  return (hit as Record<string, unknown>) || null;
}

/** 節點中文名優先取 _label，其次 name，最後 ref/id。 */
export function nodeLabel(node: Record<string, unknown> | null): string {
  if (!node) return '';
  const l = node._label;
  if (typeof l === 'string' && l) return l;
  const n = node.name;
  if (typeof n === 'string' && n) return n;
  const r = node.ref;
  if (typeof r === 'string' && r) return r;
  const id = node.id;
  return typeof id === 'string' ? id : '';
}

// ============================================================================
// 方法綁定（attachPageModelMethods）
// ============================================================================

/** 綁定在節點上的查詢方法型別（供型別推斷用）。 */
export interface BoundMethodMap {
  findNode: (selector: string, opts?: FindNodeOptions) => Record<string, unknown> | Record<string, unknown>[] | null;
  getNodeByRef: (ref: string) => Record<string, unknown> | null;
  getNodeById: (id: string) => Record<string, unknown> | null;
  findButtonByFeature: (featureId: string) => Record<string, unknown> | null;
  nodeLabel: () => string;
}

/**
 * 以 Object.defineProperty 將查詢方法綁定到目標物件（enumerable: false，不影響 JSON.stringify）。
 *
 * 每個節點的 findNode / getNodeByRef / getNodeById / findButtonByFeature 均以該節點自身為搜索根，
 * nodeLabel 以節點自身為參數。
 *
 * @param node  綁定目標（pageModel 節點，同時作為該節點方法的搜索根）
 */
function defineMethods(node: Record<string, unknown>): void {
  Object.defineProperty(node, 'findNode', {
    value: (selector: string, opts?: FindNodeOptions) =>
      findNode(node, selector, opts),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(node, 'getNodeByRef', {
    value: (ref: string) => getNodeByRef(node, ref),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(node, 'getNodeById', {
    value: (id: string) => getNodeById(node, id),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(node, 'findButtonByFeature', {
    value: (featureId: string) => findButtonByFeature(node as unknown as PageModelNode, featureId),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(node, 'nodeLabel', {
    value: () => nodeLabel(node),
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

/**
 * 遞迴遍歷子節點並綁定方法（每個節點以自身為搜索根）。
 *
 * @param node  當前節點（同時作為該節點方法的搜索根）
 */
function walkChildren(node: PageModelNode): void {
  defineMethods(node as unknown as Record<string, unknown>);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkChildren(child);
    }
  }
}

/**
 * 對 pageModel 樹上每個節點綁定 5 個查詢方法（findNode / getNodeByRef / getNodeById / findButtonByFeature / nodeLabel）。
 *
 * 綁定方式：Object.defineProperty（enumerable: false），不影響 JSON.stringify 序列化。
 * 每個節點的 findNode/getNodeByRef/getNodeById/findButtonByFeature 以該節點自身為搜索根
 * （panel.findNode(...) 只搜子樹），nodeLabel 以節點自身為參數。
 *
 * @param root pageModel 樹根
 * @returns 同一個 root（已原地綁定方法）
 */
export function attachPageModelMethods<T extends PageModelNode>(root: T): T {
  walkChildren(root);
  return root;
}
